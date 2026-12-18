import json
import logging
import mimetypes
import re
import sqlite3
import sys
import threading
import unicodedata
import webbrowser
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, unquote, urlencode, urlparse
from urllib.request import Request, urlopen

import emails


ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
DATA_DIR = ROOT / "dados"
DATABASE = DATA_DIR / "pedidos.sqlite3"
BACKUP_DIR = DATA_DIR / "backups"
SYNC_CONFIG = DATA_DIR / "sincronizacao.json"
HOST = "127.0.0.1"
PORT = 8765
ALLOWED_HOSTS = {f"{HOST}:{PORT}", f"localhost:{PORT}"}
ALLOWED_ORIGINS = {f"http://{HOST}:{PORT}", f"http://localhost:{PORT}"}
PAGE_SIZE = 10
SYNC_PAGE_LIMIT = 250
SYNC_MAX_PAGES = 20
SYNC_INTERVAL_SECONDS = 30
BACKUP_CHECK_SECONDS = 900
BACKUP_KEEP_STARTUP = 30
BACKUP_KEEP_DAILY = 30
DB_TIMEOUT_SECONDS = 30
SYNC_LOCK = threading.Lock()
SYNC_STATE_LOCK = threading.Lock()
SYNC_STATE = {
    "configured": None,  # None = ainda não rodou
    "ok": False,
    "kind": "",  # "", "connection", "config" ou "error"
    "error": "",
    "syncedAt": "",
    "changes": 0,
    "skipped": 0,
    "lastSkipped": "",
}
STATUS_LABELS = {
    "created": "Criado",
    "paid": "Pago",
    "production": "Em produção",
    "shipped": "Enviado",
    "delivered": "Entregue",
    "canceled": "Cancelado",
}
PAID_STATUSES = {"paid", "production", "shipped", "delivered"}
LOST_PAYMENT = {"refunded", "charged_back", "cancelled", "canceled"}
REMOTE_STATUSES = {"created", "paid", "canceled"}
BR_STATES = {
    "acre": "AC", "alagoas": "AL", "amapa": "AP", "amazonas": "AM", "bahia": "BA",
    "ceara": "CE", "distrito federal": "DF", "espirito santo": "ES", "goias": "GO",
    "maranhao": "MA", "mato grosso": "MT", "mato grosso do sul": "MS",
    "minas gerais": "MG", "para": "PA", "paraiba": "PB", "parana": "PR",
    "pernambuco": "PE", "piaui": "PI", "rio de janeiro": "RJ",
    "rio grande do norte": "RN", "rio grande do sul": "RS", "rondonia": "RO",
    "roraima": "RR", "santa catarina": "SC", "sao paulo": "SP", "sergipe": "SE",
    "tocantins": "TO",
}

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")


# --------------------------------------------------------------------------
# Banco de dados
# --------------------------------------------------------------------------

def connect():
    DATA_DIR.mkdir(exist_ok=True)
    connection = sqlite3.connect(DATABASE, timeout=DB_TIMEOUT_SECONDS)
    connection.row_factory = sqlite3.Row
    connection.execute(f"PRAGMA busy_timeout = {DB_TIMEOUT_SECONDS * 1000}")
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


@contextmanager
def transaction():
    db = connect()
    try:
        with db:
            yield db
    finally:
        db.close()


def enable_wal():
    db = sqlite3.connect(DATABASE, timeout=DB_TIMEOUT_SECONDS)
    try:
        mode = db.execute("PRAGMA journal_mode=WAL").fetchone()[0]
        if str(mode).lower() != "wal":
            logging.warning("Não foi possível ativar o modo WAL (modo atual: %s).", mode)
    finally:
        db.close()


def add_column(db, table, existing, name, definition):
    if name not in existing:
        db.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")


def initialize_database():
    DATA_DIR.mkdir(exist_ok=True)
    enable_wal()
    with transaction() as db:
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS customers (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                email TEXT NOT NULL DEFAULT '',
                phone TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS orders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                number INTEGER NOT NULL UNIQUE,
                customer_id INTEGER NOT NULL REFERENCES customers(id),
                status TEXT NOT NULL,
                subtotal_cents INTEGER NOT NULL,
                shipping_cents INTEGER NOT NULL DEFAULT 0,
                total_cents INTEGER NOT NULL,
                delivery_method TEXT NOT NULL DEFAULT '',
                tracking_code TEXT NOT NULL DEFAULT '',
                notes TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS order_items (
                id INTEGER PRIMARY KEY,
                order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
                product_name TEXT NOT NULL,
                quantity INTEGER NOT NULL CHECK (quantity > 0),
                unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0)
            );
            CREATE TABLE IF NOT EXISTS payments (
                id INTEGER PRIMARY KEY,
                order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
                method TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL,
                amount_cents INTEGER NOT NULL,
                transaction_code TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS deliveries (
                id INTEGER PRIMARY KEY,
                order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
                method TEXT NOT NULL DEFAULT '',
                shipping_cents INTEGER NOT NULL DEFAULT 0,
                tracking_code TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS status_history (
                id INTEGER PRIMARY KEY,
                order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
                old_status TEXT NOT NULL,
                new_status TEXT NOT NULL,
                old_status_label TEXT NOT NULL DEFAULT '',
                new_status_label TEXT NOT NULL DEFAULT '',
                changed_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS order_statuses (
                status_key TEXT PRIMARY KEY,
                label TEXT NOT NULL COLLATE NOCASE UNIQUE,
                is_custom INTEGER NOT NULL DEFAULT 0,
                sort_order INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_orders_status_created
                ON orders(status, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_customers_name
                ON customers(name COLLATE NOCASE);
            """
        )
    migrate_order_status_constraint()
    with transaction() as db:
        order_columns = {row["name"] for row in db.execute("PRAGMA table_info(orders)")}
        add_column(db, "orders", order_columns, "remote_id", "TEXT")
        add_column(db, "orders", order_columns, "remote_updated_at", "TEXT")
        # Último status informado pelo site: permite saber se a mudança veio do site
        # ou foi feita manualmente aqui, para a sincronização não desfazer ações manuais.
        add_column(db, "orders", order_columns, "remote_status", "TEXT")
        # Dados do cliente e endereço ficam no próprio pedido (não mudam em pedidos antigos).
        add_column(db, "orders", order_columns, "customer_name", "TEXT NOT NULL DEFAULT ''")
        add_column(db, "orders", order_columns, "customer_email", "TEXT NOT NULL DEFAULT ''")
        add_column(db, "orders", order_columns, "customer_phone", "TEXT NOT NULL DEFAULT ''")
        add_column(db, "orders", order_columns, "shipping_address", "TEXT NOT NULL DEFAULT ''")
        db.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_remote_id "
            "ON orders(remote_id) WHERE remote_id IS NOT NULL"
        )
        db.execute(
            "CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
        )
        db.execute(
            "CREATE TABLE IF NOT EXISTS deleted_remote_orders "
            "(remote_id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL)"
        )
        history_columns = {row["name"] for row in db.execute("PRAGMA table_info(status_history)")}
        add_column(db, "status_history", history_columns, "old_status_label", "TEXT NOT NULL DEFAULT ''")
        add_column(db, "status_history", history_columns, "new_status_label", "TEXT NOT NULL DEFAULT ''")
        db.executemany(
            "INSERT OR IGNORE INTO order_statuses(status_key,label,is_custom,sort_order) VALUES(?,?,0,?)",
            [(key, label, index) for index, (key, label) in enumerate(STATUS_LABELS.items())],
        )
        db.execute(
            "UPDATE status_history SET old_status_label=COALESCE("
            "(SELECT label FROM order_statuses WHERE status_key=old_status),'') "
            "WHERE old_status_label=''"
        )
        db.execute(
            "UPDATE status_history SET new_status_label=COALESCE("
            "(SELECT label FROM order_statuses WHERE status_key=new_status),'') "
            "WHERE new_status_label=''"
        )
        # Pedidos criados antes desta versão: copia os dados do cliente para o pedido.
        db.execute(
            "UPDATE orders SET "
            "customer_name=COALESCE((SELECT name FROM customers WHERE id=orders.customer_id),''),"
            "customer_email=COALESCE((SELECT email FROM customers WHERE id=orders.customer_id),''),"
            "customer_phone=COALESCE((SELECT phone FROM customers WHERE id=orders.customer_id),'') "
            "WHERE customer_name=''"
        )
        emails.create_table(db)
        db.execute("CREATE TABLE IF NOT EXISTS sync_failed (remote_id TEXT PRIMARY KEY, payload TEXT NOT NULL, error TEXT NOT NULL)")
        remove_orphan_customers(db)


def remove_orphan_customers(db):
    db.execute("DELETE FROM customers WHERE id NOT IN (SELECT customer_id FROM orders)")


def migrate_order_status_constraint():
    db = connect()
    try:
        db.execute("PRAGMA foreign_keys = OFF")
        db.execute("BEGIN IMMEDIATE")
        schema = db.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='orders'"
        ).fetchone()
        if schema and "CHECK (status IN" in schema["sql"]:
            db.execute(
                """
                CREATE TABLE orders_without_status_check (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    number INTEGER NOT NULL UNIQUE,
                    customer_id INTEGER NOT NULL REFERENCES customers(id),
                    status TEXT NOT NULL,
                    subtotal_cents INTEGER NOT NULL,
                    shipping_cents INTEGER NOT NULL DEFAULT 0,
                    total_cents INTEGER NOT NULL,
                    delivery_method TEXT NOT NULL DEFAULT '',
                    tracking_code TEXT NOT NULL DEFAULT '',
                    notes TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """
            )
            db.execute(
                """
                INSERT INTO orders_without_status_check
                SELECT id,number,customer_id,status,subtotal_cents,shipping_cents,total_cents,
                    delivery_method,tracking_code,notes,created_at,updated_at
                FROM orders
                """
            )
            db.execute("DROP TABLE orders")
            db.execute("ALTER TABLE orders_without_status_check RENAME TO orders")
            db.execute(
                "CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status, created_at DESC)"
            )
        db.commit()
        db.execute("PRAGMA foreign_keys = ON")
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


# --------------------------------------------------------------------------
# Backup
# --------------------------------------------------------------------------

def prune_backups(label, keep):
    files = sorted(BACKUP_DIR.glob(f"pedidos-*-{label}.sqlite3"))
    for old in files[:-keep] if keep > 0 else files:
        try:
            old.unlink()
        except OSError:
            logging.warning("Não foi possível apagar o backup antigo %s.", old.name)


def make_backup(label):
    """Copia o banco com a API de backup do SQLite (segura mesmo com o app em uso)."""
    if not DATABASE.is_file():
        return None
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    target = BACKUP_DIR / f"pedidos-{stamp}-{label}.sqlite3"
    source = sqlite3.connect(DATABASE, timeout=DB_TIMEOUT_SECONDS)
    destination = sqlite3.connect(target)
    try:
        source.backup(destination)
    except Exception:
        destination.close()
        source.close()
        target.unlink(missing_ok=True)
        raise
    destination.close()
    source.close()
    prune_backups("inicio", BACKUP_KEEP_STARTUP)
    prune_backups("diario", BACKUP_KEEP_DAILY)
    logging.info("Backup criado: %s", target.name)
    return target


def safe_backup(label):
    try:
        make_backup(label)
    except Exception:
        logging.exception("Falha ao criar o backup (%s).", label)


def backup_loop(stop_event):
    while not stop_event.wait(BACKUP_CHECK_SECONDS):
        today = datetime.now().strftime("%Y%m%d")
        if not any(BACKUP_DIR.glob(f"pedidos-{today}-*-diario.sqlite3")):
            safe_backup("diario")


# --------------------------------------------------------------------------
# Status personalizados
# --------------------------------------------------------------------------

class StatusInUseError(ValueError):
    pass


def list_statuses():
    with transaction() as db:
        return [
            {"key": row["status_key"], "label": row["label"], "custom": bool(row["is_custom"])}
            for row in db.execute(
                "SELECT status_key,label,is_custom FROM order_statuses ORDER BY sort_order,status_key"
            ).fetchall()
        ]


def status_label(db, status_key):
    row = db.execute("SELECT label FROM order_statuses WHERE status_key=?", (status_key,)).fetchone()
    return row["label"] if row else status_key


def add_custom_status(label):
    label = text(label, "nome do status", 32, True)
    if not re.search(r"[^\W_]", label, flags=re.UNICODE):
        raise ValueError("O status precisa conter ao menos uma letra ou número.")
    with transaction() as db:
        if db.execute("SELECT 1 FROM order_statuses WHERE label=? COLLATE NOCASE", (label,)).fetchone():
            raise ValueError("Já existe um status com esse nome.")
        key = f"custom-{uuid.uuid4().hex}"
        next_order = db.execute("SELECT COALESCE(MAX(sort_order),0)+1 FROM order_statuses").fetchone()[0]
        db.execute(
            "INSERT INTO order_statuses(status_key,label,is_custom,sort_order) VALUES(?,?,1,?)",
            (key, label, next_order),
        )
    return {"key": key, "label": label, "custom": True}


def remove_custom_status(status_key):
    with transaction() as db:
        status = db.execute(
            "SELECT is_custom FROM order_statuses WHERE status_key=?", (status_key,)
        ).fetchone()
        if status is None:
            raise ValueError("Status não encontrado.")
        if not status["is_custom"]:
            raise ValueError("Os status padrão não podem ser removidos.")
        usage = db.execute("SELECT COUNT(*) FROM orders WHERE status=?", (status_key,)).fetchone()[0]
        if usage:
            raise StatusInUseError(
                f"Este status está em uso por {usage} pedido(s). Altere esses pedidos antes de removê-lo."
            )
        db.execute("DELETE FROM order_statuses WHERE status_key=?", (status_key,))


# --------------------------------------------------------------------------
# Utilidades
# --------------------------------------------------------------------------

def now():
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def text(value, field, limit, required=False):
    if not isinstance(value, str):
        raise ValueError(f"Campo inválido: {field}.")
    result = " ".join(value.strip().split())
    if required and not result:
        raise ValueError(f"Preencha {field}.")
    if len(result) > limit:
        raise ValueError(f"{field.capitalize()} excede {limit} caracteres.")
    return result


def clean(value, limit):
    """Versão tolerante de text(): aceita qualquer valor, normaliza espaços e trunca."""
    if value is None:
        return ""
    if not isinstance(value, str):
        value = str(value)
    return " ".join(value.strip().split())[:limit]


def strip_accents(value):
    return "".join(
        char for char in unicodedata.normalize("NFD", value) if not unicodedata.combining(char)
    )


def normalize_state(value):
    value = clean(value, 60)
    if len(value) == 2:
        return value.upper()
    return BR_STATES.get(strip_accents(value).lower(), value[:40])


def normalize_cep(value):
    digits = re.sub(r"\D", "", clean(value, 40))[:8]
    if len(digits) == 8:
        return f"{digits[:5]}-{digits[5:]}"
    return digits


def like_pattern(search):
    escaped = search.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def money_to_cents(value, field, allow_zero=True):
    if isinstance(value, bool):
        raise ValueError(f"Valor inválido: {field}.")
    try:
        amount = round(float(value) * 100)
    except (TypeError, ValueError, OverflowError):
        raise ValueError(f"Informe um valor válido para {field}.") from None
    if amount < 0 or (not allow_zero and amount == 0) or amount > 100_000_000:
        raise ValueError(f"Valor fora do limite para {field}.")
    return amount


def find_or_create_customer(db, name, email, phone, created):
    if email:
        match = db.execute("SELECT id FROM customers WHERE email=? COLLATE NOCASE", (email,)).fetchone()
        if match:
            return match["id"]
    cursor = db.execute(
        "INSERT INTO customers(name,email,phone,created_at) VALUES(?,?,?,?)",
        (name, email, phone, created),
    )
    return cursor.lastrowid


ORDER_SELECT = """
    SELECT o.*, o.customer_name AS customer, o.customer_email AS email, o.customer_phone AS phone,
        COALESCE((SELECT p.method FROM payments p WHERE p.order_id=o.id LIMIT 1), '') AS payment_method,
        COALESCE((SELECT p.status FROM payments p WHERE p.order_id=o.id LIMIT 1), '') AS payment_status,
        (SELECT GROUP_CONCAT(product_name || ' × ' || quantity, ', ')
            FROM order_items i WHERE i.order_id=o.id) AS items
    FROM orders o
"""


def serialize_order(row):
    return {
        "id": row["id"],
        "number": row["number"],
        "customer": row["customer"],
        "email": row["email"],
        "phone": row["phone"],
        "status": row["status"],
        "subtotalCents": row["subtotal_cents"],
        "shippingCents": row["shipping_cents"],
        "totalCents": row["total_cents"],
        "paymentMethod": row["payment_method"],
        "paymentStatus": row["payment_status"],
        "deliveryMethod": row["delivery_method"],
        "trackingCode": row["tracking_code"],
        "shippingAddress": row["shipping_address"],
        "notes": row["notes"],
        "createdAt": row["created_at"],
        "items": row["items"],
    }


def list_orders(query):
    status = query.get("status", ["all"])[0]
    search = query.get("search", [""])[0].strip()[:100]
    try:
        page = max(1, int(query.get("page", ["1"])[0]))
    except ValueError:
        page = 1
    if status != "all" and status not in {item["key"] for item in list_statuses()}:
        raise ValueError("Filtro de status inválido.")

    conditions = []
    params = []
    if status != "all":
        conditions.append("o.status = ?")
        params.append(status)
    if search:
        term = like_pattern(search)
        conditions.append(
            "(CAST(o.number AS TEXT) LIKE ? ESCAPE '\\' OR o.customer_name LIKE ? ESCAPE '\\' "
            "OR o.customer_email LIKE ? ESCAPE '\\' "
            "OR EXISTS (SELECT 1 FROM order_items si WHERE si.order_id = o.id "
            "AND si.product_name LIKE ? ESCAPE '\\'))"
        )
        params.extend([term, term, term, term])
    where = f" WHERE {' AND '.join(conditions)}" if conditions else ""

    with transaction() as db:
        total = db.execute(f"SELECT COUNT(*) FROM orders o{where}", params).fetchone()[0]
        pages = max(1, (total + PAGE_SIZE - 1) // PAGE_SIZE)
        page = min(page, pages)
        rows = db.execute(
            f"{ORDER_SELECT}{where} ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?",
            [*params, PAGE_SIZE, (page - 1) * PAGE_SIZE],
        ).fetchall()
        return {
            "orders": [serialize_order(row) for row in rows],
            "page": page,
            "pages": pages,
            "total": total,
        }


def order_detail(order_id):
    with transaction() as db:
        row = db.execute(f"{ORDER_SELECT} WHERE o.id=?", (order_id,)).fetchone()
        if row is None:
            return None
        order = serialize_order(row)
        order["lines"] = [
            dict(item)
            for item in db.execute(
                "SELECT product_name AS name, quantity, unit_price_cents AS unitPriceCents "
                "FROM order_items WHERE order_id=?",
                (order_id,),
            ).fetchall()
        ]
        order["history"] = [
            {
                "oldStatus": entry["old_status"],
                "newStatus": entry["new_status"],
                "oldStatusLabel": entry["old_status_label"] or entry["old_status"],
                "newStatusLabel": entry["new_status_label"] or entry["new_status"],
                "changedAt": entry["changed_at"],
            }
            for entry in db.execute(
                "SELECT old_status, new_status, old_status_label, new_status_label, changed_at FROM status_history "
                "WHERE order_id=? ORDER BY id DESC",
                (order_id,),
            ).fetchall()
        ]
        order["emails"] = [
            {"label": status_label(db, entry["status"]), "sent": entry["sent_at"] is not None,
             "error": entry["error"]}
            for entry in db.execute(
                "SELECT status,sent_at,error FROM email_outbox WHERE order_id=? ORDER BY id", (order_id,)
            ).fetchall()
        ]
        return order


def summary():
    with transaction() as db:
        rows = db.execute(
            "SELECT status, COUNT(*) AS count FROM orders GROUP BY status"
        ).fetchall()
        status_rows = db.execute("SELECT status_key FROM order_statuses").fetchall()
        # Vendas = pedidos com pagamento aprovado, sem os cancelados.
        revenue = db.execute(
            "SELECT COALESCE(SUM(o.total_cents),0) FROM orders o WHERE o.status != 'canceled' "
            "AND EXISTS (SELECT 1 FROM payments p WHERE p.order_id=o.id AND p.status='approved')"
        ).fetchone()[0]
    counts = {row["status_key"]: 0 for row in status_rows}
    total = 0
    active = 0
    for row in rows:
        counts[row["status"]] = row["count"]
        total += row["count"]
        if row["status"] in {"paid", "production", "shipped"}:
            active += row["count"]
    return {"counts": counts, "total": total, "active": active, "revenueCents": revenue}


def create_order(payload):
    if not isinstance(payload, dict):
        raise ValueError("Dados do pedido inválidos.")
    customer_name = text(payload.get("customer", ""), "nome do cliente", 100, True)
    email = text(payload.get("email", ""), "e-mail", 120)
    phone = text(payload.get("phone", ""), "telefone", 30)
    payment_method = text(payload.get("paymentMethod", ""), "pagamento", 50)
    delivery_method = text(payload.get("deliveryMethod", ""), "entrega", 100)
    tracking_code = text(payload.get("trackingCode", ""), "código de rastreio", 80)
    address = text(payload.get("address", ""), "endereço", 500)
    notes = text(payload.get("notes", ""), "observações", 500)
    status = payload.get("status", "created")
    if not isinstance(status, str) or status not in {item["key"] for item in list_statuses()}:
        raise ValueError("Status inválido.")
    raw_items = payload.get("items")
    if raw_items is None:
        raw_items = [{
            "name": payload.get("product", ""),
            "quantity": payload.get("quantity", 1),
            "unitPrice": payload.get("unitPrice", 0),
        }]
    if not isinstance(raw_items, list) or not raw_items or len(raw_items) > 50:
        raise ValueError("Adicione de 1 a 50 produtos ao pedido.")
    items = []
    unit_count = 0
    for raw_item in raw_items:
        if not isinstance(raw_item, dict):
            raise ValueError("Um dos itens do pedido é inválido.")
        name = text(raw_item.get("name", ""), "produto", 180, True)
        try:
            quantity = int(raw_item.get("quantity", 1))
        except (TypeError, ValueError):
            raise ValueError("Quantidade inválida.") from None
        if quantity < 1 or quantity > 1000:
            raise ValueError("A quantidade de cada produto deve ficar entre 1 e 1000.")
        unit_count += quantity
        if unit_count > 1000:
            raise ValueError("A quantidade total não pode passar de 1000 unidades.")
        unit_price = money_to_cents(raw_item.get("unitPrice", 0), "preço unitário", allow_zero=False)
        items.append((name, quantity, unit_price))
    shipping = money_to_cents(payload.get("shipping", 0), "frete")
    subtotal = sum(quantity * unit_price for _, quantity, unit_price in items)
    total = subtotal + shipping
    created = now()

    with transaction() as db:
        customer_id = find_or_create_customer(db, customer_name, email, phone, created)
        cursor = db.execute(
            "INSERT INTO orders(number,customer_id,status,subtotal_cents,shipping_cents,total_cents,"
            "delivery_method,tracking_code,notes,created_at,updated_at,"
            "customer_name,customer_email,customer_phone,shipping_address) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (0, customer_id, status, subtotal, shipping, total, delivery_method, tracking_code, notes,
             created, created, customer_name, email, phone, address),
        )
        order_id = cursor.lastrowid
        db.execute("UPDATE orders SET number=? WHERE id=?", (1000 + order_id, order_id))
        db.executemany(
            "INSERT INTO order_items(order_id,product_name,quantity,unit_price_cents) VALUES(?,?,?,?)",
            [(order_id, name, quantity, unit_price) for name, quantity, unit_price in items],
        )
        db.execute(
            "INSERT INTO payments(order_id,method,status,amount_cents) VALUES(?,?,?,?)",
            (order_id, payment_method, "approved" if status in PAID_STATUSES else "pending", total),
        )
        db.execute(
            "INSERT INTO deliveries(order_id,method,shipping_cents,tracking_code) VALUES(?,?,?,?)",
            (order_id, delivery_method, shipping, tracking_code),
        )
        db.execute(
            "INSERT INTO status_history(order_id,old_status,new_status,old_status_label,new_status_label,changed_at) "
            "VALUES(?,?,?,?,?,?)",
            (order_id, "", status, "", status_label(db, status), created),
        )
    return order_id


# --------------------------------------------------------------------------
# Sincronização com o site
# --------------------------------------------------------------------------

class SyncUnavailableError(Exception):
    """Erro de configuração, de resposta da API ou de dados inválidos."""


class SyncConnectionError(SyncUnavailableError):
    """Falha de rede ou recusa da API (internet fora do ar, token errado...)."""


UUID_PATTERN = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", re.I
)


def read_sync_config():
    if not SYNC_CONFIG.is_file():
        return None
    try:
        config = json.loads(SYNC_CONFIG.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        raise SyncUnavailableError("O arquivo de sincronização está inválido.")
    if not isinstance(config, dict):
        raise SyncUnavailableError("O arquivo de sincronização está inválido.")

    api_url = config.get("api_url")
    token = config.get("token")
    if not isinstance(api_url, str) or not isinstance(token, str) or len(token) < 32:
        raise SyncUnavailableError("Configure o endereço da API e o token no arquivo de sincronização.")
    parsed = urlparse(api_url)
    if (
        parsed.scheme != "https"
        or not parsed.netloc
        or parsed.query
        or parsed.fragment
        or parsed.path.rstrip("/") != "/api/orders-sync"
    ):
        raise SyncUnavailableError("O endereço da API deve usar HTTPS e terminar em /api/orders-sync.")
    return {"api_url": api_url.rstrip("/"), "token": token}


def get_sync_cursor():
    with transaction() as db:
        rows = {
            row["key"]: row["value"]
            for row in db.execute(
                "SELECT key,value FROM sync_state WHERE key IN ('remote_updated_at','remote_id')"
            )
        }
    if "remote_updated_at" not in rows or "remote_id" not in rows:
        return None
    return {"updatedAt": rows["remote_updated_at"], "id": rows["remote_id"]}


def normalize_sync_datetime(value, field):
    if not isinstance(value, str):
        raise SyncUnavailableError(f"A API retornou uma data inválida para {field}.")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise SyncUnavailableError(f"A API retornou uma data inválida para {field}.") from None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone().isoformat(timespec="seconds")


def save_sync_cursor(cursor):
    if not isinstance(cursor, dict):
        return
    updated_at = cursor.get("updatedAt")
    remote_id = cursor.get("id")
    if not isinstance(updated_at, str) or not isinstance(remote_id, str):
        raise SyncUnavailableError("A API retornou um cursor de sincronização inválido.")
    with transaction() as db:
        db.executemany(
            "INSERT OR REPLACE INTO sync_state(key,value) VALUES(?,?)",
            [("remote_updated_at", updated_at), ("remote_id", remote_id)],
        )


def build_address(address):
    street = clean(address.get("street"), 120)
    number = clean(address.get("number"), 20)
    city = clean(address.get("city"), 100)
    state = normalize_state(address.get("state"))
    cep = normalize_cep(address.get("cep"))
    parts = [
        ", ".join(part for part in (street, number) if part),
        clean(address.get("complement"), 80),
        clean(address.get("neighborhood"), 100),
        " - ".join(part for part in (city, state) if part),
        f"CEP {cep}" if cep else "",
    ]
    return ", ".join(part for part in parts if part)[:500]


def import_remote_order(db, remote):
    """Importa um pedido do site. Devolve 'imported' ou 'ignored' (pedido excluído localmente)."""
    if not isinstance(remote, dict):
        raise SyncUnavailableError("A API retornou um pedido inválido.")
    remote_id = remote.get("id")
    customer = remote.get("customer")
    address = remote.get("shipping_address")
    raw_items = remote.get("items")
    if (
        not isinstance(remote_id, str)
        or not UUID_PATTERN.fullmatch(remote_id)
        or not isinstance(customer, dict)
        or not isinstance(address, dict)
        or not isinstance(raw_items, list)
        or not raw_items
        or len(raw_items) > 50
    ):
        raise SyncUnavailableError("dados incompletos para o pedido")

    if db.execute("SELECT 1 FROM deleted_remote_orders WHERE remote_id=?", (remote_id,)).fetchone():
        return "ignored"

    customer_name = clean(customer.get("name"), 100) or "Cliente sem nome"
    email = clean(customer.get("email"), 120)
    phone = clean(customer.get("phone"), 30)
    payment_status = clean(remote.get("payment_status"), 40) or "pending"
    payment_method = clean(remote.get("payment_method"), 60) or "Mercado Pago"
    payment_code = clean(remote.get("payment_id"), 80)
    remote_updated_at = clean(remote.get("updated_at"), 80)
    local_created_at = normalize_sync_datetime(clean(remote.get("created_at"), 80), "criação")
    local_updated_at = normalize_sync_datetime(remote_updated_at, "atualização")
    subtotal = remote.get("subtotal_cents")
    shipping = remote.get("shipping_cents")
    total = remote.get("total_cents")
    if any(isinstance(value, bool) or not isinstance(value, int) or value < 0 for value in (subtotal, shipping, total)):
        raise SyncUnavailableError("valores inválidos")
    if subtotal + shipping != total:
        raise SyncUnavailableError("total inconsistente")

    items = []
    item_units = 0
    for item in raw_items:
        if not isinstance(item, dict):
            raise SyncUnavailableError("item inválido")
        name = clean(item.get("name"), 180) or "Produto sem nome"
        size = clean(item.get("size"), 20)
        color = clean(item.get("color"), 40)
        quantity = item.get("quantity")
        unit_price = item.get("unit_price_cents")
        if (
            isinstance(quantity, bool) or not isinstance(quantity, int) or quantity < 1 or quantity > 1000
            or isinstance(unit_price, bool) or not isinstance(unit_price, int) or unit_price < 0
        ):
            raise SyncUnavailableError("quantidade ou preço inválido")
        item_units += quantity
        if item_units > 1000:
            raise SyncUnavailableError("quantidade excessiva de produtos")
        variant = " / ".join(part for part in (f"Tam. {size}" if size else "", color) if part)
        items.append((f"{name} — {variant}" if variant else name, quantity, unit_price))

    address_text = build_address(address)
    remote_status = remote.get("status")
    if remote_status not in REMOTE_STATUSES:
        remote_status = "paid" if payment_status == "approved" else "created"

    existing = db.execute(
        "SELECT id,status,remote_status FROM orders WHERE remote_id=?", (remote_id,)
    ).fetchone()

    if existing:
        old_status = existing["status"]
        previous_remote = existing["remote_status"]
        # O status do site só é aplicado quando ele realmente mudou no site e o pedido
        # ainda está como o site o deixou. Mudanças manuais feitas aqui são preservadas.
        if previous_remote is None:
            next_status = remote_status if old_status == "created" else old_status
        elif remote_status != previous_remote and old_status == previous_remote:
            next_status = remote_status
        else:
            next_status = old_status
        if remote_status != previous_remote and next_status != remote_status:
            logging.info(
                "Pedido %s: o site mudou para '%s', mas o status local '%s' foi mantido.",
                remote_id, remote_status, old_status,
            )
        before = db.execute("SELECT status FROM payments WHERE order_id=?", (existing["id"],)).fetchone()
        # Pagamento perdido agora: cancela o que ainda não saiu, mesmo com mudança manual.
        if (payment_status in LOST_PAYMENT and before and before["status"] not in LOST_PAYMENT
                and old_status not in {"created", "shipped", "delivered"}):
            next_status = "canceled"
        db.execute(
            "UPDATE orders SET status=?,subtotal_cents=?,shipping_cents=?,total_cents=?,"
            "shipping_address=?,customer_name=?,customer_email=?,customer_phone=?,"
            "updated_at=?,remote_updated_at=?,remote_status=? WHERE id=?",
            (next_status, subtotal, shipping, total, address_text, customer_name, email, phone,
             local_updated_at, remote_updated_at, remote_status, existing["id"]),
        )
        db.execute(
            "UPDATE payments SET method=?,status=?,amount_cents=?,transaction_code=? WHERE order_id=?",
            (payment_method, payment_status, total, payment_code, existing["id"]),
        )
        db.execute(
            "UPDATE deliveries SET method='Envio',shipping_cents=? WHERE order_id=?",
            (shipping, existing["id"]),
        )
        if old_status != next_status:
            db.execute(
                "INSERT INTO status_history(order_id,old_status,new_status,old_status_label,new_status_label,changed_at) "
                "VALUES(?,?,?,?,?,?)",
                (existing["id"], old_status, next_status, status_label(db, old_status),
                 status_label(db, next_status), local_updated_at),
            )
            emails.queue(db, existing["id"], old_status, next_status)
    else:
        customer_id = find_or_create_customer(db, customer_name, email, phone, local_created_at)
        cursor = db.execute(
            "INSERT INTO orders(number,customer_id,status,subtotal_cents,shipping_cents,total_cents,"
            "delivery_method,tracking_code,notes,created_at,updated_at,remote_id,remote_updated_at,"
            "remote_status,customer_name,customer_email,customer_phone,shipping_address) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (0, customer_id, remote_status, subtotal, shipping, total, "Envio", "", "", local_created_at,
             local_updated_at, remote_id, remote_updated_at, remote_status, customer_name, email, phone,
             address_text),
        )
        order_id = cursor.lastrowid
        db.execute("UPDATE orders SET number=? WHERE id=?", (1000 + order_id, order_id))
        db.executemany(
            "INSERT INTO order_items(order_id,product_name,quantity,unit_price_cents) VALUES(?,?,?,?)",
            [(order_id, name, quantity, unit_price) for name, quantity, unit_price in items],
        )
        db.execute(
            "INSERT INTO payments(order_id,method,status,amount_cents,transaction_code) VALUES(?,?,?,?,?)",
            (order_id, payment_method, payment_status, total, payment_code),
        )
        db.execute(
            "INSERT INTO deliveries(order_id,method,shipping_cents,tracking_code) VALUES(?,?,?,?)",
            (order_id, "Envio", shipping, ""),
        )
        db.execute(
            "INSERT INTO status_history(order_id,old_status,new_status,old_status_label,new_status_label,changed_at) "
            "VALUES(?,?,?,?,?,?)",
            (order_id, "", remote_status, "", status_label(db, remote_status), local_created_at),
        )
        # Pedido que já chega pago: avisa só se for recente, para não escrever a clientes antigos.
        age = datetime.now(timezone.utc) - datetime.fromisoformat(local_created_at)
        if remote_status == "paid" and age.days < 3:
            emails.queue(db, order_id, "created", "paid")
    return "imported"


def import_remote_orders(orders):
    """Importa um lote pedido a pedido. Um pedido inválido é registrado no log e pulado;
    erros do banco (ex.: bloqueado) interrompem o lote sem avançar o cursor."""
    if not isinstance(orders, list):
        raise SyncUnavailableError("A API retornou uma lista de pedidos inválida.")
    imported = 0
    skipped = []
    for remote in orders:
        remote_id = remote.get("id") if isinstance(remote, dict) else None
        try:
            with transaction() as db:
                result = import_remote_order(db, remote)
        except (SyncUnavailableError, ValueError) as error:
            reason = f"pedido {remote_id or '?'}: {error}"
            logging.warning("Pedido ignorado na sincronização (%s).", reason)
            skipped.append(reason)
            if isinstance(remote_id, str):
                with transaction() as db:
                    db.execute("INSERT OR REPLACE INTO sync_failed VALUES(?,?,?)",
                               (remote_id, json.dumps(remote), str(error)))
            continue
        with transaction() as db:
            db.execute("DELETE FROM sync_failed WHERE remote_id=?", (remote_id,))
        if result == "imported":
            imported += 1
    return imported, skipped


def sync_remote_orders():
    config = read_sync_config()
    if config is None:
        return {"configured": False, "imported": 0, "skipped": []}

    imported = 0
    skipped = []
    with SYNC_LOCK:
        with transaction() as db:
            pending = [json.loads(row["payload"]) for row in db.execute("SELECT payload FROM sync_failed")]
        imported += import_remote_orders(pending)[0]
        cursor = get_sync_cursor()
        for _ in range(SYNC_MAX_PAGES):
            query = {}
            if cursor:
                query = {
                    "cursor_updated_at": cursor["updatedAt"],
                    "cursor_id": cursor["id"],
                }
            url = config["api_url"]
            if query:
                url = f"{url}?{urlencode(query)}"
            request = Request(url, headers={"Authorization": f"Bearer {config['token']}", "Accept": "application/json"})
            try:
                with urlopen(request, timeout=15) as response:
                    payload = json.loads(response.read().decode("utf-8"))
            except HTTPError as error:
                logging.warning("Sincronização online recusada (HTTP %s).", error.code)
                raise SyncConnectionError("A API recusou a sincronização. Confira o token e a URL.") from None
            except (URLError, TimeoutError, OSError, json.JSONDecodeError, UnicodeDecodeError):
                logging.warning("Falha de conexão ou resposta inválida durante a sincronização online.")
                raise SyncConnectionError("Não foi possível acessar a sincronização online. Verifique a internet e tente novamente.") from None

            if (
                not isinstance(payload, dict)
                or not isinstance(payload.get("orders"), list)
                or not isinstance(payload.get("hasMore"), bool)
            ):
                raise SyncUnavailableError("A API retornou uma resposta de sincronização inválida.")
            page_imported, page_skipped = import_remote_orders(payload.get("orders"))
            imported += page_imported
            skipped.extend(page_skipped)
            previous_cursor = cursor
            next_cursor = payload.get("cursor")
            if next_cursor and next_cursor != cursor:
                save_sync_cursor(next_cursor)
                cursor = next_cursor
            if not payload.get("hasMore"):
                break
            if not next_cursor or next_cursor == previous_cursor:
                raise SyncUnavailableError("A API não avançou o cursor de sincronização.")
    return {"configured": True, "imported": imported, "skipped": skipped, "syncedAt": now()}


def run_sync_cycle():
    """Uma rodada de sincronização; grava o resultado em SYNC_STATE para a tela consultar."""
    try:
        result = sync_remote_orders()
    except SyncConnectionError as error:
        update = {"configured": True, "ok": False, "kind": "connection", "error": str(error)}
    except SyncUnavailableError as error:
        logging.warning("Sincronização com problema: %s", error)
        update = {"configured": True, "ok": False, "kind": "config", "error": str(error)}
    except Exception as error:
        logging.exception("Erro inesperado na sincronização.")
        update = {"configured": True, "ok": False, "kind": "error",
                  "error": f"Erro inesperado: {error}"}
    else:
        if not result["configured"]:
            update = {"configured": False, "ok": False, "kind": "", "error": ""}
        else:
            update = {"configured": True, "ok": True, "kind": "", "error": "",
                      "syncedAt": result["syncedAt"]}
            if result["imported"]:
                logging.info("Sincronização online concluída: %s pedidos processados.", result["imported"])
        with SYNC_STATE_LOCK:
            if result["imported"]:
                SYNC_STATE["changes"] += 1
            if result["skipped"]:
                SYNC_STATE["lastSkipped"] = result["skipped"][-1]
    with SYNC_STATE_LOCK:
        SYNC_STATE.update(update)


def sync_loop(stop_event):
    while not stop_event.is_set():
        run_sync_cycle()
        stop_event.wait(SYNC_INTERVAL_SECONDS)


def sync_state():
    with transaction() as db:
        failed = db.execute("SELECT remote_id,error FROM sync_failed").fetchall()
    with SYNC_STATE_LOCK:
        state = dict(SYNC_STATE)
    state["skipped"] = len(failed)
    if failed:
        state["lastSkipped"] = f"pedido {failed[-1][0]}: {failed[-1][1]}"
    return state


# --------------------------------------------------------------------------
# Alterações de pedidos
# --------------------------------------------------------------------------

def parse_ids(ids, empty_message="Selecione ao menos um pedido."):
    if not isinstance(ids, list) or not ids or len(ids) > 500:
        raise ValueError(empty_message)
    try:
        return list(dict.fromkeys(int(order_id) for order_id in ids))
    except (TypeError, ValueError):
        raise ValueError("Identificador de pedido inválido.") from None


def update_orders(ids, status=None, tracking_code=None):
    ids = parse_ids(ids)
    if status is not None and status not in {item["key"] for item in list_statuses()}:
        raise ValueError("Status inválido.")
    if tracking_code is not None:
        tracking_code = text(tracking_code, "código de rastreio", 80)
    changed = now()
    with transaction() as db:
        for order_id in ids:
            row = db.execute("SELECT status, remote_id FROM orders WHERE id=?", (order_id,)).fetchone()
            if row is None:
                continue
            if status is not None and status != row["status"]:
                db.execute(
                    "INSERT INTO status_history(order_id,old_status,new_status,old_status_label,new_status_label,changed_at) "
                    "VALUES(?,?,?,?,?,?)",
                    (
                        order_id,
                        row["status"],
                        status,
                        status_label(db, row["status"]),
                        status_label(db, status),
                        changed,
                    ),
                )
                db.execute("UPDATE orders SET status=?,updated_at=? WHERE id=?", (status, changed, order_id))
                # Pedidos do site: o pagamento pertence ao Mercado Pago, não é alterado aqui.
                # Status personalizados nunca mexem no pagamento.
                if row["remote_id"] is None:
                    if status in PAID_STATUSES:
                        db.execute("UPDATE payments SET status='approved' WHERE order_id=?", (order_id,))
                    elif status == "canceled":
                        db.execute("UPDATE payments SET status='cancelled' WHERE order_id=?", (order_id,))
                    elif status == "created":
                        db.execute("UPDATE payments SET status='pending' WHERE order_id=?", (order_id,))
            old_code = db.execute("SELECT tracking_code FROM orders WHERE id=?", (order_id,)).fetchone()[0]
            if tracking_code is not None:
                db.execute(
                    "UPDATE orders SET tracking_code=?,updated_at=? WHERE id=?",
                    (tracking_code, changed, order_id),
                )
                db.execute("UPDATE deliveries SET tracking_code=? WHERE order_id=?", (tracking_code, order_id))
            if status is not None:
                emails.queue(db, order_id, row["status"], status)
            if tracking_code and tracking_code != old_code:
                emails.resend_tracking(db, order_id)


def delete_orders(ids):
    ids = parse_ids(ids)
    placeholders = ",".join("?" for _ in ids)
    with transaction() as db:
        remote_ids = [
            row["remote_id"]
            for row in db.execute(
                f"SELECT remote_id FROM orders WHERE id IN ({placeholders}) AND remote_id IS NOT NULL", ids
            )
        ]
        # Lembra os pedidos do site que foram excluídos, para a sincronização não recriá-los.
        db.executemany(
            "INSERT OR IGNORE INTO deleted_remote_orders(remote_id,deleted_at) VALUES(?,?)",
            [(remote_id, now()) for remote_id in remote_ids],
        )
        db.executemany("DELETE FROM orders WHERE id=?", [(order_id,) for order_id in ids])
        remove_orphan_customers(db)


def picking_report(ids):
    ids = parse_ids(ids, "Selecione ao menos um pedido para o relatório.")
    with transaction() as db:
        orders = db.execute(
            "SELECT id,number FROM orders WHERE id IN (%s) ORDER BY number" % ",".join("?" for _ in ids),
            ids,
        ).fetchall()
        if len(orders) != len(ids):
            raise ValueError("Um ou mais pedidos selecionados não foram encontrados.")
        blocked = db.execute(
            "SELECT o.number FROM orders o JOIN payments p ON p.order_id=o.id WHERE o.id IN (%s) "
            "AND (o.status='canceled' OR p.status IN ('refunded','charged_back','cancelled','canceled','in_mediation'))"
            % ",".join("?" for _ in ids), ids).fetchall()
        if blocked:
            raise ValueError("Não separar (cancelado ou pagamento contestado): " + ", ".join(f"#{r[0]}" for r in blocked))
        items = db.execute(
            "SELECT i.product_name, SUM(i.quantity) AS quantity, "
            "GROUP_CONCAT(DISTINCT o.number) AS order_numbers "
            "FROM order_items i JOIN orders o ON o.id=i.order_id "
            "WHERE o.id IN (%s) GROUP BY i.product_name COLLATE NOCASE "
            "ORDER BY i.product_name COLLATE NOCASE" % ",".join("?" for _ in ids),
            ids,
        ).fetchall()
    return {
        "orders": [row["number"] for row in orders],
        "items": [
            {
                "name": row["product_name"],
                "quantity": row["quantity"],
                "orders": sorted(int(number) for number in row["order_numbers"].split(",")),
            }
            for row in items
        ],
    }


# --------------------------------------------------------------------------
# Servidor HTTP
# --------------------------------------------------------------------------

CONTENT_SECURITY_POLICY = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; "
    "form-action 'self'; frame-ancestors 'none'"
)


class RequestHandler(BaseHTTPRequestHandler):
    server_version = "ALUZLocal/1.0"

    def log_message(self, format_string, *args):
        logging.info("%s - %s", self.address_string(), format_string % args)

    def security_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", CONTENT_SECURITY_POLICY)
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store")

    def send_json(self, status_code, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.security_headers()
        self.end_headers()
        self.wfile.write(data)

    def read_json(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise ValueError("Requisição inválida.") from None
        if length < 1 or length > 16_384:
            raise ValueError("Tamanho da requisição inválido.")
        if self.headers.get_content_type() != "application/json":
            raise ValueError("Formato de requisição inválido.")
        try:
            payload = json.loads(self.rfile.read(length))
        except (json.JSONDecodeError, UnicodeDecodeError):
            raise ValueError("JSON inválido.") from None
        if not isinstance(payload, dict):
            raise ValueError("Dados inválidos.")
        return payload

    def check_host(self):
        # Bloqueia DNS rebinding: só aceita o endereço local como destino da requisição.
        host = (self.headers.get("Host") or "").lower()
        if host not in ALLOWED_HOSTS:
            self.send_json(403, {"error": "Host não permitido."})
            return False
        return True

    def check_origin(self):
        origin = self.headers.get("Origin")
        if origin and origin not in ALLOWED_ORIGINS:
            self.send_json(403, {"error": "Origem não permitida."})
            return False
        return True

    def dispatch(self, handler, check_origin):
        try:
            if not self.check_host():
                return
            if check_origin and not self.check_origin():
                return
            handler()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except (OverflowError, TypeError):
            logging.exception("Requisição inválida em %s %s", self.command, self.path)
            self.safe_error(400, "Requisição inválida.")
        except sqlite3.OperationalError as error:
            logging.exception("Erro do banco de dados em %s %s", self.command, self.path)
            busy = "locked" in str(error).lower() or "busy" in str(error).lower()
            self.safe_error(
                503 if busy else 500,
                "O banco de dados está ocupado. Tente novamente em instantes."
                if busy else "Erro no banco de dados. Veja a janela do aplicativo.",
            )
        except Exception:
            logging.exception("Erro inesperado em %s %s", self.command, self.path)
            self.safe_error(500, "Erro interno do aplicativo. Os detalhes estão na janela preta.")

    def safe_error(self, status_code, message):
        try:
            self.send_json(status_code, {"error": message})
        except Exception:
            pass

    def do_GET(self):
        self.dispatch(self.handle_get, check_origin=False)

    def do_POST(self):
        self.dispatch(self.handle_post, check_origin=True)

    def do_PATCH(self):
        self.dispatch(self.handle_patch, check_origin=True)

    def do_DELETE(self):
        self.dispatch(self.handle_delete, check_origin=True)

    def handle_get(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/") and not self.check_origin():
            return
        if parsed.path == "/api/sync":
            self.send_json(200, sync_state())
            return
        if parsed.path == "/api/statuses":
            self.send_json(200, {"statuses": list_statuses()})
            return
        if parsed.path == "/api/orders":
            try:
                self.send_json(200, list_orders(parse_qs(parsed.query)))
            except ValueError as error:
                self.send_json(400, {"error": str(error)})
            return
        if parsed.path == "/api/summary":
            self.send_json(200, summary())
            return
        if parsed.path.startswith("/api/orders/"):
            try:
                order_id = int(parsed.path.rsplit("/", 1)[1])
            except ValueError:
                self.send_json(400, {"error": "Identificador inválido."})
                return
            order = order_detail(order_id)
            self.send_json(200 if order else 404, order or {"error": "Pedido não encontrado."})
            return
        path = unquote(parsed.path).lstrip("/")
        if not path:
            path = "index.html"
        target = (STATIC / path).resolve()
        if STATIC.resolve() not in target.parents or not target.is_file():
            self.send_error(404)
            return
        content = target.read_bytes()
        content_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", f"{content_type}; charset=utf-8" if content_type.startswith("text/") or content_type == "application/javascript" else content_type)
        self.send_header("Content-Length", str(len(content)))
        self.security_headers()
        self.end_headers()
        self.wfile.write(content)

    def handle_post(self):
        try:
            payload = self.read_json()
            if self.path == "/api/orders":
                order_id = create_order(payload)
                self.send_json(201, {"id": order_id, "order": order_detail(order_id)})
            elif self.path == "/api/statuses":
                self.send_json(201, add_custom_status(payload.get("label", "")))
            elif self.path == "/api/orders/picking":
                self.send_json(200, picking_report(payload.get("ids")))
            else:
                self.send_json(404, {"error": "Rota não encontrada."})
        except ValueError as error:
            self.send_json(409 if isinstance(error, StatusInUseError) else 400, {"error": str(error)})

    def handle_patch(self):
        if self.path != "/api/orders" and not self.path.startswith("/api/orders/"):
            self.send_json(404, {"error": "Rota não encontrada."})
            return
        try:
            payload = self.read_json()
            if self.path == "/api/orders":
                if "status" not in payload:
                    raise ValueError("Informe o novo status.")
                if payload["status"] not in {status["key"] for status in list_statuses()}:
                    raise ValueError("Status inválido.")
                update_orders(payload.get("ids"), status=payload.get("status"))
                self.send_json(200, {"ok": True})
                return
            order_id = int(self.path.rsplit("/", 1)[1])
            if order_id < 1:
                raise ValueError("Identificador de pedido inválido.")
            if "status" not in payload and "trackingCode" not in payload:
                raise ValueError("Informe o status ou o código de rastreio.")
            if "status" in payload and payload["status"] not in {status["key"] for status in list_statuses()}:
                raise ValueError("Status inválido.")
            update_orders([order_id], status=payload.get("status"), tracking_code=payload.get("trackingCode"))
            self.send_json(200, {"ok": True})
        except (ValueError, IndexError) as error:
            self.send_json(400, {"error": str(error)})

    def handle_delete(self):
        if self.path.startswith("/api/statuses/"):
            status_key = self.path.rsplit("/", 1)[1]
            try:
                remove_custom_status(status_key)
            except StatusInUseError as error:
                self.send_json(409, {"error": str(error)})
            except ValueError as error:
                self.send_json(400, {"error": str(error)})
            else:
                self.send_json(200, {"ok": True})
            return
        if self.path != "/api/orders" and not self.path.startswith("/api/orders/"):
            self.send_json(404, {"error": "Rota não encontrada."})
            return
        try:
            if self.path == "/api/orders":
                payload = self.read_json()
                delete_orders(payload.get("ids"))
            else:
                if self.headers.get("Content-Length") is not None:
                    self.read_json()
                order_id = int(self.path.rsplit("/", 1)[1])
                if order_id < 1:
                    raise ValueError("Identificador de pedido inválido.")
                delete_orders([order_id])
            self.send_json(200, {"ok": True})
        except (ValueError, IndexError) as error:
            self.send_json(400, {"error": str(error)})


class LocalHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = False


if __name__ == "__main__":
    # Backup antes de qualquer migração e antes de aceitar conexões.
    safe_backup("inicio")
    if not any(BACKUP_DIR.glob(f"pedidos-{datetime.now():%Y%m%d}-*-diario.sqlite3")):
        safe_backup("diario")
    initialize_database()
    emails.create_config_file()
    url = f"http://{HOST}:{PORT}"
    try:
        server = LocalHTTPServer((HOST, PORT), RequestHandler)
    except OSError as error:
        logging.error(
            "Não foi possível abrir a porta %s (%s). O aplicativo provavelmente já está aberto; "
            "abrindo o painel existente no navegador.", PORT, error,
        )
        webbrowser.open(url)
        sys.exit(2)
    stop_event = threading.Event()
    threading.Thread(target=sync_loop, args=(stop_event,), daemon=True, name="sync").start()
    threading.Thread(target=backup_loop, args=(stop_event,), daemon=True, name="backup").start()
    threading.Thread(target=emails.loop, args=(stop_event,), daemon=True, name="emails").start()
    logging.info("Gestão de pedidos ALUZ disponível em %s", url)
    threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        logging.info("Encerrando a aplicação local.")
    finally:
        stop_event.set()
        server.server_close()