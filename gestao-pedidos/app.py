import json
import logging
import mimetypes
import re
import sqlite3
import threading
import webbrowser
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, unquote, urlencode, urlparse
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
DATA_DIR = ROOT / "dados"
DATABASE = DATA_DIR / "pedidos.sqlite3"
SYNC_CONFIG = DATA_DIR / "sincronizacao.json"
HOST = "127.0.0.1"
PORT = 8765
PAGE_SIZE = 10
SYNC_PAGE_LIMIT = 250
SYNC_MAX_PAGES = 20
SYNC_LOCK = threading.Lock()
STATUS_LABELS = {
    "created": "Criado",
    "paid": "Pago",
    "production": "Em produção",
    "shipped": "Enviado",
    "delivered": "Entregue",
    "canceled": "Cancelado",
}

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")


def connect():
    DATA_DIR.mkdir(exist_ok=True)
    connection = sqlite3.connect(DATABASE)
    connection.row_factory = sqlite3.Row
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


def initialize_database():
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
        if "remote_id" not in order_columns:
            db.execute("ALTER TABLE orders ADD COLUMN remote_id TEXT")
        if "remote_updated_at" not in order_columns:
            db.execute("ALTER TABLE orders ADD COLUMN remote_updated_at TEXT")
        db.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_remote_id "
            "ON orders(remote_id) WHERE remote_id IS NOT NULL"
        )
        db.execute(
            "CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
        )
        history_columns = {row["name"] for row in db.execute("PRAGMA table_info(status_history)")}
        if "old_status_label" not in history_columns:
            db.execute("ALTER TABLE status_history ADD COLUMN old_status_label TEXT NOT NULL DEFAULT ''")
        if "new_status_label" not in history_columns:
            db.execute("ALTER TABLE status_history ADD COLUMN new_status_label TEXT NOT NULL DEFAULT ''")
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
        term = f"%{search}%"
        conditions.append(
            "(CAST(o.number AS TEXT) LIKE ? OR c.name LIKE ? OR c.email LIKE ? "
            "OR EXISTS (SELECT 1 FROM order_items si WHERE si.order_id = o.id "
            "AND si.product_name LIKE ?))"
        )
        params.extend([term, term, term, term])
    where = f" WHERE {' AND '.join(conditions)}" if conditions else ""

    with transaction() as db:
        total = db.execute(f"SELECT COUNT(*) FROM orders o JOIN customers c ON c.id=o.customer_id{where}", params).fetchone()[0]
        pages = max(1, (total + PAGE_SIZE - 1) // PAGE_SIZE)
        page = min(page, pages)
        rows = db.execute(
            f"""
            SELECT o.*, c.name AS customer, c.email, c.phone,
                COALESCE((SELECT p.method FROM payments p WHERE p.order_id=o.id LIMIT 1), '') AS payment_method,
                COALESCE((SELECT p.status FROM payments p WHERE p.order_id=o.id LIMIT 1), '') AS payment_status,
                (SELECT GROUP_CONCAT(product_name || ' × ' || quantity, ', ')
                    FROM order_items i WHERE i.order_id=o.id) AS items
            FROM orders o JOIN customers c ON c.id=o.customer_id
            {where} ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?
            """,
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
        row = db.execute(
            """
            SELECT o.*, c.name AS customer, c.email, c.phone,
                COALESCE((SELECT p.method FROM payments p WHERE p.order_id=o.id LIMIT 1), '') AS payment_method,
                COALESCE((SELECT p.status FROM payments p WHERE p.order_id=o.id LIMIT 1), '') AS payment_status,
                (SELECT GROUP_CONCAT(product_name || ' × ' || quantity, ', ')
                    FROM order_items i WHERE i.order_id=o.id) AS items
            FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.id=?
            """,
            (order_id,),
        ).fetchone()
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
        return order


def summary():
    with transaction() as db:
        rows = db.execute(
            "SELECT status, COUNT(*) AS count, COALESCE(SUM(total_cents),0) AS revenue "
            "FROM orders GROUP BY status"
        ).fetchall()
        status_rows = db.execute("SELECT status_key FROM order_statuses").fetchall()
    counts = {row["status_key"]: 0 for row in status_rows}
    revenue = 0
    total = 0
    active = 0
    for row in rows:
        counts[row["status"]] = row["count"]
        total += row["count"]
        if row["status"] in {"paid", "production", "shipped"}:
            active += row["count"]
        if row["status"] != "canceled":
            revenue += row["revenue"]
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
    notes = text(payload.get("notes", ""), "observações", 500)
    status = payload.get("status", "created")
    if status not in {item["key"] for item in list_statuses()}:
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
        unit_price = money_to_cents(raw_item.get("unitPrice", 0), "preço unitário")
        items.append((name, quantity, unit_price))
    shipping = money_to_cents(payload.get("shipping", 0), "frete")
    subtotal = sum(quantity * unit_price for _, quantity, unit_price in items)
    total = subtotal + shipping
    created = now()

    with transaction() as db:
        customer_id = None
        if email:
            match = db.execute("SELECT id FROM customers WHERE email=? COLLATE NOCASE", (email,)).fetchone()
            if match:
                customer_id = match["id"]
        if customer_id is None:
            cursor = db.execute(
                "INSERT INTO customers(name,email,phone,created_at) VALUES(?,?,?,?)",
                (customer_name, email, phone, created),
            )
            customer_id = cursor.lastrowid
        else:
            db.execute("UPDATE customers SET name=?, phone=? WHERE id=?", (customer_name, phone, customer_id))

        cursor = db.execute(
            "INSERT INTO orders(number,customer_id,status,subtotal_cents,shipping_cents,total_cents,"
            "delivery_method,tracking_code,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (0, customer_id, status, subtotal, shipping, total, delivery_method, tracking_code, notes, created, created),
        )
        order_id = cursor.lastrowid
        db.execute("UPDATE orders SET number=? WHERE id=?", (1000 + order_id, order_id))
        db.executemany(
            "INSERT INTO order_items(order_id,product_name,quantity,unit_price_cents) VALUES(?,?,?,?)",
            [(order_id, name, quantity, unit_price) for name, quantity, unit_price in items],
        )
        db.execute(
            "INSERT INTO payments(order_id,method,status,amount_cents) VALUES(?,?,?,?)",
            (order_id, payment_method, "approved" if status in {"paid", "production", "shipped", "delivered"} else "pending", total),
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


class SyncUnavailableError(Exception):
    pass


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


def import_remote_orders(orders):
    if not isinstance(orders, list):
        raise SyncUnavailableError("A API retornou uma lista de pedidos inválida.")
    imported = 0
    with transaction() as db:
        for remote in orders:
            if not isinstance(remote, dict):
                raise SyncUnavailableError("A API retornou um pedido inválido.")
            remote_id = remote.get("id")
            customer = remote.get("customer")
            address = remote.get("shipping_address")
            raw_items = remote.get("items")
            if (
                not isinstance(remote_id, str)
                or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", remote_id, re.I)
                or not isinstance(customer, dict)
                or not isinstance(address, dict)
                or not isinstance(raw_items, list)
                or not raw_items
                or len(raw_items) > 50
            ):
                raise SyncUnavailableError("A API retornou dados incompletos para um pedido.")

            customer_name = text(customer.get("name", ""), "nome do cliente", 100, True)
            email = text(customer.get("email", ""), "e-mail", 120)
            phone = text(customer.get("phone", ""), "telefone", 30)
            payment_status = text(remote.get("payment_status", "pending"), "status do pagamento", 40, True)
            payment_method = text(remote.get("payment_method", "Mercado Pago"), "pagamento", 60, True)
            created_at = text(remote.get("created_at", ""), "data de criação", 80, True)
            remote_updated_at = text(remote.get("updated_at", ""), "data de atualização", 80, True)
            local_created_at = normalize_sync_datetime(created_at, "criação")
            local_updated_at = normalize_sync_datetime(remote_updated_at, "atualização")
            subtotal = remote.get("subtotal_cents")
            shipping = remote.get("shipping_cents")
            total = remote.get("total_cents")
            if any(isinstance(value, bool) or not isinstance(value, int) or value < 0 for value in (subtotal, shipping, total)):
                raise SyncUnavailableError("A API retornou valores inválidos para um pedido.")
            if subtotal + shipping != total:
                raise SyncUnavailableError("A API retornou um total de pedido inconsistente.")

            items = []
            item_units = 0
            for item in raw_items:
                if not isinstance(item, dict):
                    raise SyncUnavailableError("A API retornou um item inválido.")
                name = text(item.get("name", ""), "produto", 180, True)
                size = text(item.get("size", ""), "tamanho", 20)
                color = text(item.get("color", ""), "cor", 40)
                quantity = item.get("quantity")
                unit_price = item.get("unit_price_cents")
                if (
                    isinstance(quantity, bool) or not isinstance(quantity, int) or quantity < 1 or quantity > 1000
                    or isinstance(unit_price, bool) or not isinstance(unit_price, int) or unit_price < 0
                ):
                    raise SyncUnavailableError("A API retornou quantidade ou preço inválido.")
                item_units += quantity
                if item_units > 1000:
                    raise SyncUnavailableError("A API retornou quantidade excessiva de produtos.")
                variant = " / ".join(part for part in (f"Tam. {size}" if size else "", color) if part)
                items.append((f"{name} — {variant}" if variant else name, quantity, unit_price))

            address_parts = [
                ", ".join(part for part in (text(address.get("street", ""), "rua", 120), text(address.get("number", ""), "número", 20)) if part),
                text(address.get("complement", ""), "complemento", 80),
                text(address.get("neighborhood", ""), "bairro", 100),
                " - ".join(part for part in (text(address.get("city", ""), "cidade", 100), text(address.get("state", ""), "estado", 2)) if part),
                f"CEP {text(address.get('cep', ''), 'CEP', 8)}" if address.get("cep") else "",
            ]
            address_note = ", ".join(part for part in address_parts if part)[:500]
            local_status = remote.get("status")
            if local_status not in {"created", "paid", "canceled"}:
                local_status = "paid" if payment_status == "approved" else "created"
            existing = db.execute(
                "SELECT id,status FROM orders WHERE remote_id=?", (remote_id,)
            ).fetchone()
            customer_id = None
            if email:
                match = db.execute(
                    "SELECT id FROM customers WHERE email=? COLLATE NOCASE", (email,)
                ).fetchone()
                if match:
                    customer_id = match["id"]
                    db.execute(
                        "UPDATE customers SET name=?,phone=? WHERE id=?",
                        (customer_name, phone, customer_id),
                    )
            if customer_id is None:
                cursor = db.execute(
                    "INSERT INTO customers(name,email,phone,created_at) VALUES(?,?,?,?)",
                    (customer_name, email, phone, created_at),
                )
                customer_id = cursor.lastrowid

            if existing:
                old_status = existing["status"]
                next_status = local_status if old_status in {"created", "paid", "canceled"} else old_status
                db.execute(
                    "UPDATE orders SET status=?,subtotal_cents=?,shipping_cents=?,total_cents=?,"
                    "notes=?,updated_at=?,remote_updated_at=? WHERE id=?",
                    (next_status, subtotal, shipping, total, address_note, local_updated_at, remote_updated_at, existing["id"]),
                )
                db.execute(
                    "UPDATE payments SET method=?,status=?,amount_cents=?,transaction_code=? WHERE order_id=?",
                    (payment_method, payment_status, total, text(remote.get("payment_id") or "", "identificador do pagamento", 80), existing["id"]),
                )
                db.execute(
                    "UPDATE deliveries SET method='Envio',shipping_cents=? WHERE order_id=?",
                    (shipping, existing["id"]),
                )
                if old_status != next_status:
                    db.execute(
                        "INSERT INTO status_history(order_id,old_status,new_status,old_status_label,new_status_label,changed_at) "
                        "VALUES(?,?,?,?,?,?)",
                        (existing["id"], old_status, next_status, status_label(db, old_status), status_label(db, next_status), local_updated_at),
                    )
                db.execute("UPDATE orders SET customer_id=? WHERE id=?", (customer_id, existing["id"]))
            else:
                cursor = db.execute(
                    "INSERT INTO orders(number,customer_id,status,subtotal_cents,shipping_cents,total_cents,"
                    "delivery_method,tracking_code,notes,created_at,updated_at,remote_id,remote_updated_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (0, customer_id, local_status, subtotal, shipping, total, "Envio", "", address_note, local_created_at, local_updated_at, remote_id, remote_updated_at),
                )
                order_id = cursor.lastrowid
                db.execute("UPDATE orders SET number=? WHERE id=?", (1000 + order_id, order_id))
                db.executemany(
                    "INSERT INTO order_items(order_id,product_name,quantity,unit_price_cents) VALUES(?,?,?,?)",
                    [(order_id, name, quantity, unit_price) for name, quantity, unit_price in items],
                )
                db.execute(
                    "INSERT INTO payments(order_id,method,status,amount_cents,transaction_code) VALUES(?,?,?,?,?)",
                    (order_id, payment_method, payment_status, total, text(remote.get("payment_id") or "", "identificador do pagamento", 80)),
                )
                db.execute(
                    "INSERT INTO deliveries(order_id,method,shipping_cents,tracking_code) VALUES(?,?,?,?)",
                    (order_id, "Envio", shipping, ""),
                )
                db.execute(
                    "INSERT INTO status_history(order_id,old_status,new_status,old_status_label,new_status_label,changed_at) "
                    "VALUES(?,?,?,?,?,?)",
                    (order_id, "", local_status, "", status_label(db, local_status), local_created_at),
                )
            imported += 1
    return imported


def sync_remote_orders():
    config = read_sync_config()
    if config is None:
        return {"configured": False, "imported": 0}

    imported = 0
    with SYNC_LOCK:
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
                raise SyncUnavailableError("A API recusou a sincronização. Confira o token e a URL.") from None
            except (URLError, TimeoutError, OSError, json.JSONDecodeError, UnicodeDecodeError):
                logging.warning("Falha de conexão ou resposta inválida durante a sincronização online.")
                raise SyncUnavailableError("Não foi possível acessar a sincronização online. Verifique a internet e tente novamente.") from None

            if (
                not isinstance(payload, dict)
                or not isinstance(payload.get("orders"), list)
                or not isinstance(payload.get("hasMore"), bool)
            ):
                raise SyncUnavailableError("A API retornou uma resposta de sincronização inválida.")
            imported += import_remote_orders(payload.get("orders"))
            previous_cursor = cursor
            next_cursor = payload.get("cursor")
            if next_cursor and next_cursor != cursor:
                save_sync_cursor(next_cursor)
                cursor = next_cursor
            if not payload.get("hasMore"):
                return {"configured": True, "imported": imported, "syncedAt": now()}
            if not next_cursor or next_cursor == previous_cursor:
                raise SyncUnavailableError("A API não avançou o cursor de sincronização.")
        return {"configured": True, "imported": imported, "syncedAt": now()}


def update_orders(ids, status=None, tracking_code=None):
    if not isinstance(ids, list) or not ids or len(ids) > 500:
        raise ValueError("Selecione ao menos um pedido.")
    try:
        ids = list(dict.fromkeys(int(order_id) for order_id in ids))
    except (TypeError, ValueError):
        raise ValueError("Identificador de pedido inválido.") from None
    if status is not None and status not in {item["key"] for item in list_statuses()}:
        raise ValueError("Status inválido.")
    if tracking_code is not None:
        tracking_code = text(tracking_code, "código de rastreio", 80)
    changed = now()
    with transaction() as db:
        for order_id in ids:
            row = db.execute("SELECT status FROM orders WHERE id=?", (order_id,)).fetchone()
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
                payment_status = "approved" if status in {"paid", "production", "shipped", "delivered"} else (
                    "cancelled" if status == "canceled" else "pending"
                )
                db.execute("UPDATE payments SET status=? WHERE order_id=?", (payment_status, order_id))
            if tracking_code is not None:
                db.execute(
                    "UPDATE orders SET tracking_code=?,updated_at=? WHERE id=?",
                    (tracking_code, changed, order_id),
                )
                db.execute("UPDATE deliveries SET tracking_code=? WHERE order_id=?", (tracking_code, order_id))


def delete_orders(ids):
    if not isinstance(ids, list) or not ids or len(ids) > 500:
        raise ValueError("Selecione ao menos um pedido.")
    try:
        ids = list(dict.fromkeys(int(order_id) for order_id in ids))
    except (TypeError, ValueError):
        raise ValueError("Identificador de pedido inválido.") from None
    with transaction() as db:
        db.executemany("DELETE FROM orders WHERE id=?", [(order_id,) for order_id in ids])


def picking_report(ids):
    if not isinstance(ids, list) or not ids or len(ids) > 500:
        raise ValueError("Selecione ao menos um pedido para o relatório.")
    try:
        ids = list(dict.fromkeys(int(order_id) for order_id in ids))
    except (TypeError, ValueError):
        raise ValueError("Identificador de pedido inválido.") from None
    with transaction() as db:
        orders = db.execute(
            "SELECT id,number FROM orders WHERE id IN (%s) ORDER BY number" % ",".join("?" for _ in ids),
            ids,
        ).fetchall()
        if len(orders) != len(ids):
            raise ValueError("Um ou mais pedidos selecionados não foram encontrados.")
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


class RequestHandler(BaseHTTPRequestHandler):
    server_version = "ALUZLocal/1.0"

    def log_message(self, format_string, *args):
        logging.info("%s - %s", self.address_string(), format_string % args)

    def send_json(self, status_code, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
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

    def check_origin(self):
        origin = self.headers.get("Origin")
        if origin and origin not in {f"http://{HOST}:{PORT}", f"http://localhost:{PORT}"}:
            self.send_json(403, {"error": "Origem não permitida."})
            return False
        return True

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/sync":
            if not self.check_origin():
                return
            try:
                result = sync_remote_orders()
                if result.get("configured"):
                    logging.info("Sincronização online concluída: %s pedidos processados.", result["imported"])
                self.send_json(200, result)
            except (SyncUnavailableError, ValueError) as error:
                self.send_json(503, {"error": str(error)})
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
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(content)

    def do_POST(self):
        if not self.check_origin():
            return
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

    def do_PATCH(self):
        if not self.check_origin():
            return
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

    def do_DELETE(self):
        if not self.check_origin():
            return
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
    initialize_database()
    server = LocalHTTPServer((HOST, PORT), RequestHandler)
    url = f"http://{HOST}:{PORT}"
    logging.info("Gestão de pedidos ALUZ disponível em %s", url)
    threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        logging.info("Encerrando a aplicação local.")
    finally:
        server.server_close()
