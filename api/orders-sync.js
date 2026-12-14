const { timingSafeEqual } = require("node:crypto");
const { listChangedOrders } = require("../lib/order-store");

const PAGE_SIZE = 250;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isAuthorized(req) {
  const expected = process.env.ORDER_SYNC_TOKEN;
  const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!expected || !/^[A-Za-z0-9_-]{32,}$/.test(expected)) return false;
  const expectedBuffer = Buffer.from(expected);
  const suppliedBuffer = Buffer.from(supplied);
  if (suppliedBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(suppliedBuffer, expectedBuffer);
}

module.exports = async function ordersSync(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Método não permitido." });
  }
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Acesso não autorizado." });
  }

  const updatedAt = typeof req.query.cursor_updated_at === "string" ? req.query.cursor_updated_at : "";
  const id = typeof req.query.cursor_id === "string" ? req.query.cursor_id : "";
  let cursor = null;
  if (updatedAt || id) {
    if (!updatedAt || !id || Number.isNaN(Date.parse(updatedAt)) || !UUID_PATTERN.test(id)) {
      return res.status(400).json({ error: "Cursor de sincronização inválido." });
    }
    cursor = { updatedAt, id };
  }

  try {
    const orders = await listChangedOrders(cursor, PAGE_SIZE);
    const last = orders[orders.length - 1];
    return res.status(200).json({
      orders,
      hasMore: orders.length === PAGE_SIZE,
      cursor: last ? { updatedAt: last.updated_at, id: last.id } : cursor
    });
  } catch (error) {
    console.error("[ALUZ] Não foi possível consultar os pedidos para sincronização.");
    return res.status(503).json({ error: "A sincronização online está temporariamente indisponível." });
  }
};
