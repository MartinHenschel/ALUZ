"""E-mails automáticos para o cliente quando o pedido muda de etapa.

A configuração fica em dados/email.json (criado na primeira execução, desligado).
Teste o envio com: python emails.py seu-email@exemplo.com
"""
import json
import logging
import re
import smtplib
import sqlite3
import ssl
import sys
import time
from email.message import EmailMessage
from email.utils import formataddr
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CONFIG = ROOT / "dados" / "email.json"
DATABASE = ROOT / "dados" / "pedidos.sqlite3"
WAIT_SECONDS = 60           # tempo para desfazer um clique errado antes de o e-mail sair
CHECK_SECONDS = 15
RETRY_SECONDS = 300
MAX_REFUSALS = 5            # recusas do provedor antes de desistir de um e-mail
EMAIL_PATTERN = re.compile(r"[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]{2,}")

FOOTER = "\n\nDúvidas? Chame a gente no WhatsApp {whatsapp}.\n\nEquipe ALUZ"

MESSAGES = {
    "paid": ("Pagamento confirmado - pedido #{numero}",
             "Olá, {nome}!\n\nRecebemos o pagamento do seu pedido #{numero}.\n\n{itens}"),
    "production": ("Seu pedido #{numero} está em produção",
                   "Olá, {nome}!\n\nSeu pedido #{numero} está em produção.\n\n{itens}"),
    "shipped": ("Seu pedido #{numero} foi enviado",
                "Olá, {nome}!\n\nSeu pedido #{numero} está a caminho.\n{rastreio}"),
    "delivered": ("Pedido #{numero} entregue",
                  "Olá, {nome}!\n\nSeu pedido #{numero} consta como entregue. Obrigado por comprar na ALUZ!"),
    "canceled": ("Pedido #{numero} cancelado",
                 "Olá, {nome}!\n\nSeu pedido #{numero} foi cancelado."),
    "outras": ("Atualização do pedido #{numero}",
               "Olá, {nome}!\n\nSeu pedido #{numero} mudou para a etapa: {etapa}."),
}


def default_config():
    return {
        "ativo": False,
        "servidor": "smtp.gmail.com",
        "porta": 465,
        "usuario": "",
        "senha_app": "",
        "nome_remetente": "ALUZ",
        "whatsapp": "(47) 98928-8039",
        "mensagens": {
            key: {"assunto": subject, "texto": body + FOOTER}
            for key, (subject, body) in MESSAGES.items()
        },
    }


def create_config_file():
    if CONFIG.exists():
        return
    CONFIG.parent.mkdir(exist_ok=True)
    CONFIG.write_text(json.dumps(default_config(), ensure_ascii=False, indent=2), encoding="utf-8")


def read_config():
    """Devolve a configuração, ou None se o envio estiver desligado ou incompleto."""
    try:
        # utf-8-sig: o Bloco de Notas pode gravar o arquivo com BOM
        config = json.loads(CONFIG.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as error:
        logging.warning("dados/email.json está inválido; e-mails desligados (%s).", error)
        return None
    if not isinstance(config, dict) or config.get("ativo") is not True:
        return None
    if not config.get("usuario") or not config.get("senha_app"):
        logging.warning("Preencha usuario e senha_app em dados/email.json.")
        return None
    return config


def create_table(db):
    db.execute(
        "CREATE TABLE IF NOT EXISTS email_outbox ("
        "id INTEGER PRIMARY KEY,"
        "order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,"
        "status TEXT NOT NULL,"
        "queued_at REAL NOT NULL,"
        "next_try REAL NOT NULL,"
        "sent_at REAL,"
        "refusals INTEGER NOT NULL DEFAULT 0,"
        "error TEXT NOT NULL DEFAULT '',"
        "UNIQUE(order_id, status))"  # cada etapa avisa o cliente uma única vez
    )


def queue(db, order_id, old_status, new_status):
    """Coloca o aviso na fila, dentro da mesma transação que mudou a etapa."""
    if old_status == new_status or new_status == "created" or read_config() is None:
        return
    if new_status == "canceled" and old_status == "created":
        return  # checkout abandonado: não há o que avisar
    now = time.time()
    db.execute(
        "INSERT OR IGNORE INTO email_outbox(order_id,status,queued_at,next_try) VALUES(?,?,?,?)",
        (order_id, new_status, now, now + WAIT_SECONDS),
    )


def compose(config, recipient, values, status):
    defaults = default_config()["mensagens"]
    custom = config.get("mensagens") if isinstance(config.get("mensagens"), dict) else {}
    # Status personalizados podem ter texto próprio, usando o nome do status como chave.
    template = (custom.get(status) or custom.get(values["etapa"]) or defaults.get(status)
                or custom.get("outras") or defaults["outras"])

    def fill(source):
        return re.sub(r"\{(\w+)\}", lambda m: str(values.get(m.group(1), m.group(0))), str(source))

    message = EmailMessage()
    message["From"] = formataddr((str(config.get("nome_remetente") or "ALUZ"), config["usuario"]))
    message["To"] = recipient
    message["Subject"] = " ".join(fill(template["assunto"]).split())
    message.set_content(fill(template["texto"]))
    return message


def send(config, message):
    host = config.get("servidor") or "smtp.gmail.com"
    port = int(config.get("porta") or 465)
    with smtplib.SMTP_SSL(host, port, timeout=20, context=ssl.create_default_context()) as smtp:
        smtp.login(config["usuario"], str(config["senha_app"]).replace(" ", ""))
        smtp.send_message(message)


def connect():
    db = sqlite3.connect(DATABASE, timeout=30)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


def run_once():
    config = read_config()
    if config is None:
        return
    db = connect()
    try:
        pending = db.execute(
            "SELECT e.id,e.status,e.refusals,o.id AS order_id,o.status AS current,o.number,"
            "o.customer_name,o.customer_email,o.tracking_code,s.label "
            "FROM email_outbox e JOIN orders o ON o.id=e.order_id "
            "LEFT JOIN order_statuses s ON s.status_key=e.status "
            "WHERE e.sent_at IS NULL AND e.next_try<=? AND e.refusals<? ORDER BY e.id LIMIT 20",
            (time.time(), MAX_REFUSALS),
        ).fetchall()
        for row in pending:
            recipient = row["customer_email"].strip()
            if row["current"] != row["status"] or not EMAIL_PATTERN.fullmatch(recipient):
                with db:  # a etapa já mudou de novo, ou o pedido não tem e-mail válido
                    db.execute("DELETE FROM email_outbox WHERE id=?", (row["id"],))
                continue
            items = db.execute(
                "SELECT product_name,quantity FROM order_items WHERE order_id=?", (row["order_id"],)
            ).fetchall()
            values = {
                "nome": (row["customer_name"].split() or ["cliente"])[0],
                "numero": row["number"],
                "etapa": row["label"] or row["status"],
                "rastreio": f"Código de rastreio: {row['tracking_code']}" if row["tracking_code"] else "",
                "itens": "\n".join(f"- {i['quantity']}x {i['product_name']}" for i in items),
                "whatsapp": config.get("whatsapp", ""),
            }
            try:
                send(config, compose(config, recipient, values, row["status"]))
            except (smtplib.SMTPRecipientsRefused, smtplib.SMTPDataError, ValueError, KeyError, TypeError) as error:
                failure, refused = error, 1
            except (smtplib.SMTPException, OSError) as error:
                failure, refused = error, 0  # sem internet ou senha errada: tenta de novo depois
            else:
                with db:
                    db.execute("UPDATE email_outbox SET sent_at=?,error='' WHERE id=?", (time.time(), row["id"]))
                logging.info("E-mail do pedido #%s enviado (%s).", row["number"], values["etapa"])
                continue
            logging.warning("E-mail do pedido #%s não enviado: %s", row["number"], failure)
            with db:
                db.execute(
                    "UPDATE email_outbox SET refusals=refusals+?,error=?,next_try=? WHERE id=?",
                    (refused, str(failure)[:300], time.time() + RETRY_SECONDS, row["id"]),
                )
    finally:
        db.close()


def loop(stop_event):
    while not stop_event.wait(CHECK_SECONDS):
        try:
            run_once()
        except Exception:
            logging.exception("Erro inesperado no envio de e-mails.")


def main():
    create_config_file()
    address = sys.argv[1] if len(sys.argv) > 1 else input("Enviar e-mail de teste para: ").strip()
    config = read_config()
    if config is None:
        print('Abra dados/email.json, preencha usuario e senha_app e mude "ativo" para true.')
        return 1
    values = {"nome": "Teste", "numero": 0, "etapa": "Em produção", "rastreio": "",
              "itens": "- 1x Polo ALUZ", "whatsapp": config.get("whatsapp", "")}
    try:
        send(config, compose(config, address, values, "production"))
    except Exception as error:
        print(f"Não foi possível enviar: {error}")
        return 1
    print(f"E-mail de teste enviado para {address}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())