const { URL } = require("node:url");

function getSupabaseConfig() {
  const rawUrl = process.env.SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY;
  const legacyServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!rawUrl || (!secretKey && !legacyServiceRoleKey)) {
    throw new Error("O banco online não está configurado.");
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("A URL do banco online é inválida.");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("A URL do banco online precisa ser HTTPS e apontar para a raiz do projeto.");
  }

  return {
    baseUrl: url.origin,
    apiKey: secretKey || legacyServiceRoleKey,
    bearerToken: secretKey ? "" : legacyServiceRoleKey
  };
}

async function supabaseRequest(path, options = {}) {
  const { baseUrl, apiKey, bearerToken } = getSupabaseConfig();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`${baseUrl}/rest/v1/${path}`, {
      ...options,
      signal: controller.signal,
      headers: {
        apikey: apiKey,
        ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
        "Content-Type": "application/json",
        ...options.headers
      }
    });
    const body = await response.text();
    if (!response.ok) {
      console.error(`[ALUZ] Falha no banco online (HTTP ${response.status}).`);
      throw new Error(`O banco online respondeu com HTTP ${response.status}.`);
    }
    return body ? JSON.parse(body) : null;
  } finally {
    clearTimeout(timeout);
  }
}

async function insertOrder(order) {
  const query = new URLSearchParams({ select: "id" });
  const inserted = await supabaseRequest(`orders?${query}`, {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(order)
  });
  if (!Array.isArray(inserted) || inserted.length !== 1 || inserted[0].id !== order.id) {
    throw new Error("O banco online não confirmou o registro do pedido.");
  }
  return inserted[0];
}

async function updatePayment(orderId, payment) {
  const query = new URLSearchParams({ id: `eq.${orderId}`, select: "id" });
  const updated = await supabaseRequest(`orders?${query}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(payment)
  });
  if (!Array.isArray(updated) || updated.length !== 1) {
    throw new Error("O pedido do pagamento não foi encontrado no banco online.");
  }
}

async function listChangedOrders(cursor, limit = 250) {
  const query = new URLSearchParams({
    select: "id,customer,items,shipping_address,subtotal_cents,shipping_cents,total_cents,status,payment_status,payment_method,payment_id,created_at,updated_at",
    order: "updated_at.asc,id.asc",
    limit: String(limit)
  });
  if (cursor) {
    query.set(
      "or",
      `(updated_at.gt.${cursor.updatedAt},and(updated_at.eq.${cursor.updatedAt},id.gt.${cursor.id}))`
    );
  }
  return supabaseRequest(`orders?${query}`);
}

module.exports = {
  getSupabaseConfig,
  insertOrder,
  updatePayment,
  listChangedOrders
};
