"""E-mails automáticos para o cliente quando o pedido muda de etapa.

A configuração fica em dados/email.json (criado na primeira execução, desligado).
O visual vem de email_template.html e logo.jpg (na mesma pasta deste arquivo).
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
from html import escape
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CONFIG = ROOT / "dados" / "email.json"
DATABASE = ROOT / "dados" / "pedidos.sqlite3"
TEMPLATE = ROOT / "email_template.html"
LOGO = ROOT / "logo.jpg"
WAIT_SECONDS = 60           # tempo para desfazer um clique errado antes de o e-mail sair
CHECK_SECONDS = 15
RETRY_SECONDS = 300
MAX_REFUSALS = 5            # recusas do provedor antes de desistir de um e-mail
EMAIL_PATTERN = re.compile(r"[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]{2,}")

FOOTER = "\n\nDúvidas? Chame a gente no WhatsApp {whatsapp}.\n\nEquipe ALUZ"

# status: (assunto, título do e-mail, mensagem)
MESSAGES = {
    "paid": ("Pagamento confirmado - pedido #{numero}", "Pagamento confirmado!",
             "Recebemos o pagamento do seu pedido. Em breve ele entra em produção e avisaremos você a cada etapa."),
    "production": ("Seu pedido #{numero} está em produção", "Seu pedido está em produção",
                   "Estamos preparando seu pedido com todo cuidado. Avisaremos quando ele for enviado."),
    "shipped": ("Seu pedido #{numero} foi enviado", "Seu pedido está a caminho!",
                "Seu pedido já saiu e está a caminho do endereço abaixo."),
    "delivered": ("Pedido #{numero} entregue", "Pedido entregue",
                  "Seu pedido consta como entregue. Obrigado por comprar na ALUZ!"),
    "canceled": ("Pedido #{numero} cancelado", "Pedido cancelado",
                 "Seu pedido foi cancelado. Se você não solicitou isso, fale com a gente."),
    "outras": ("Atualização do pedido #{numero}", "Atualização do seu pedido",
               "Seu pedido mudou para a etapa: {etapa}."),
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
        "link_pedido_base": "",   # ex.: https://seusite.com.br/pedido/  (vazio = sem botão)
        "mensagens": {
            key: {"assunto": subject, "titulo": title, "mensagem": text}
            for key, (subject, title, text) in MESSAGES.items()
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


def resend_tracking(db, order_id):
    """Reenvia o aviso de envio se ele já saiu e o rastreio mudou depois."""
    if read_config() is None:
        return
    db.execute(
        "UPDATE email_outbox SET sent_at=NULL,refusals=0,error='',next_try=? "
        "WHERE order_id=? AND status='shipped' AND sent_at IS NOT NULL "
        "AND (SELECT status FROM orders WHERE id=?)='shipped'",
        (time.time() + WAIT_SECONDS, order_id, order_id))


def body_from_text(source):
    """Tira do "texto" o que o visual já mostra: saudação, itens, rastreio e assinatura."""
    skip = ("Olá", "{itens}", "{rastreio}", "Dúvidas", "Equipe")
    lines = (line.strip() for line in str(source or "").splitlines())
    return "\n".join(line for line in lines if line and not line.startswith(skip))


# ---------------------------------------------------------------- visual (HTML)

def brl(value):
    return "R$" + f"{value:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")


def pick(row, *names):
    """Primeiro campo existente e preenchido do pedido (os nomes das colunas podem variar)."""
    if row is None:
        return None
    keys = row.keys()
    for name in names:
        if name in keys and row[name] not in (None, ""):
            return row[name]
    return None


def money(row, *names):
    """Valor em reais; colunas terminadas em 'cents'/'centavos' são divididas por 100."""
    if row is None:
        return None
    keys = row.keys()
    for name in names:
        if name in keys and row[name] is not None:
            try:
                value = float(row[name])
            except (TypeError, ValueError):
                continue
            return value / 100 if name.endswith(("cents", "centavos")) else value
    return None


def _cell(label, value, strong=False):
    weight = "bold" if strong else "normal"
    return (
        '<tr>'
        f'<td style="padding:14px 0;border-bottom:1px solid #e5e5e5;font-size:12px;color:#777;">{label}</td>'
        f'<td align="right" style="padding:14px 0;border-bottom:1px solid #e5e5e5;font-size:12px;'
        f'font-weight:{weight};">{value}</td></tr>'
    )


def item_rows(items):
    html = ""
    for item in items:
        price = money(item, "unit_price", "price", "unit_price_cents", "price_cents")
        price_html = (f'{brl(price)} <span style="font-weight:normal;font-size:11px;">cada um</span>'
                      if price is not None else "")
        html += (
            '<tr>'
            '<td style="padding:14px 0;border-bottom:1px solid #e5e5e5;font-size:14px;font-weight:bold;">'
            f'{escape(str(item["product_name"]))} '
            f'<span style="font-weight:normal;font-size:12px;">x {item["quantity"]}</span></td>'
            '<td align="right" style="padding:14px 0;border-bottom:1px solid #e5e5e5;font-size:14px;'
            f'font-weight:bold;white-space:nowrap;">{price_html}</td></tr>'
        )
    return html


def address_block(order):
    fields = [
        ("Endereço", pick(order, "address", "street", "shipping_address", "endereco")),
        ("Bairro", pick(order, "neighborhood", "district", "bairro")),
        ("Cidade", pick(order, "city", "cidade")),
        ("CEP", pick(order, "zip", "zip_code", "postal_code", "cep")),
        ("Estado", pick(order, "state", "estado")),
    ]
    lines = "".join(f'<p style="margin:0 0 6px 0;font-size:12px;color:#444;">{label}: {escape(str(value))}</p>'
                    for label, value in fields if value)
    return ('<p style="font-weight:bold;font-size:14px;margin:20px 0 10px 0;">Dados de envio:</p>' + lines
            if lines else "")


def render_html(config, order, items, values, title, text, with_logo):
    try:
        html = TEMPLATE.read_text(encoding="utf-8")
    except OSError:
        return None  # sem template: segue só com texto simples

    shipping = money(order, "shipping", "shipping_cost", "freight", "frete", "shipping_cents", "shipping_cost_cents")
    discount = money(order, "discount", "discount_amount", "desconto", "discount_cents")
    total = money(order, "total", "total_amount", "grand_total", "total_cents")
    if total is None:
        subtotal = sum((money(i, "unit_price", "price", "unit_price_cents", "price_cents") or 0) * i["quantity"]
                       for i in items)
        total = subtotal + (shipping or 0) - (discount or 0) if subtotal else None
    coupon = pick(order, "coupon", "coupon_code", "discount_code", "cupom")
    coupon_html = f' (<span style="font-weight:bold;">{escape(str(coupon))}</span>)' if coupon else ""

    link_base = str(config.get("link_pedido_base") or "")
    button = ""
    if link_base:
        button = (
            '<table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:28px auto;">'
            '<tr><td style="background:#e6e6e6;border-radius:4px;">'
            f'<a href="{escape(link_base + str(values["numero"]))}" style="display:inline-block;padding:14px 40px;'
            'font-size:14px;font-weight:bold;color:#333;text-decoration:none;">Siga o status do seu pedido</a>'
            '</td></tr></table>'
        )

    tracking = values["rastreio"]
    parts = {
        "assunto": escape(values["assunto"]),
        "titulo": escape(title),
        "mensagem": escape(text).replace("\n", "<br>"),
        "numero": escape(str(values["numero"])),
        "linhas_itens": item_rows(items),
        "linha_frete": _cell("Custo de frete:", brl(shipping), True) if shipping is not None else "",
        "linha_desconto": _cell(f"Desconto{coupon_html}:", "-" + brl(discount), True) if discount else "",
        "total": brl(total) if total is not None else "",
        "bloco_rastreio": (f'<p style="font-size:14px;margin:12px 0;">{escape(tracking)}</p>' if tracking else ""),
        "bloco_endereco": address_block(order),
        "bloco_botao": button,
        "logo_src": "cid:logo" if with_logo else "",
        "whatsapp": escape(str(config.get("whatsapp", ""))),
        "whatsapp_numero": "55" + re.sub(r"\D", "", str(config.get("whatsapp", ""))),
    }
    if not total and not parts["linha_frete"]:
        pass  # pedido sem valores no banco: a linha TOTAL fica vazia, os itens continuam aparecendo
    for key, value in parts.items():
        html = html.replace("{{" + key + "}}", value)
    return html


def compose(config, recipient, values, status, order=None, items=()):
    defaults = default_config()["mensagens"]
    custom = config.get("mensagens") if isinstance(config.get("mensagens"), dict) else {}
    # Status personalizados podem ter texto próprio, usando o nome do status como chave.
    template = (custom.get(status) or custom.get(values["etapa"]) or defaults.get(status)
                or custom.get("outras") or defaults["outras"])
    fallback = defaults.get(status) or defaults["outras"]

    def fill(source):
        return re.sub(r"\{(\w+)\}", lambda m: str(values.get(m.group(1), m.group(0))), str(source))

    subject = " ".join(fill(template.get("assunto") or fallback["assunto"]).split())
    title = fill(template.get("titulo") or fallback["titulo"])
    text = fill(template.get("mensagem") or body_from_text(template.get("texto")) or fallback["mensagem"])
    # texto simples (para quem não vê HTML): usa o "texto" antigo do JSON, se houver
    plain = fill(template["texto"]) if template.get("texto") else fill(
        f"Olá, {{nome}}!\n\n{text}\n\n{{itens}}\n{{rastreio}}" + FOOTER)

    message = EmailMessage()
    message["From"] = formataddr((str(config.get("nome_remetente") or "ALUZ"), config["usuario"]))
    message["To"] = recipient
    message["Subject"] = subject
    message.set_content(plain)

    logo = None
    try:
        logo = LOGO.read_bytes()
    except OSError:
        pass
    html = render_html(config, order, list(items), dict(values, assunto=subject), title, text, logo is not None)
    if html:
        message.add_alternative(html, subtype="html")
        if logo:
            message.get_payload()[1].add_related(logo, "image", "jpeg", cid="<logo>", filename="logo.jpg")
    return message


# ---------------------------------------------------------------- envio e fila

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
            items = db.execute("SELECT * FROM order_items WHERE order_id=?", (row["order_id"],)).fetchall()
            order = db.execute("SELECT * FROM orders WHERE id=?", (row["order_id"],)).fetchone()
            values = {
                "nome": (row["customer_name"].split() or ["cliente"])[0],
                "numero": row["number"],
                "etapa": row["label"] or row["status"],
                "rastreio": f"Código de rastreio: {row['tracking_code']}" if row["tracking_code"] else "",
                "itens": "\n".join(f"- {i['quantity']}x {i['product_name']}" for i in items),
                "whatsapp": config.get("whatsapp", ""),
            }
            try:
                send(config, compose(config, recipient, values, row["status"], order, items))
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