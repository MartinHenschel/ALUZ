const { createHmac, timingSafeEqual } = require("node:crypto");
const { updatePayment } = require("../lib/order-store");

function queryValue(req, key) {
  const value = req.query && req.query[key];
  if (typeof value === "string") return value;
  try {
    return new URL(req.url, "https://aluz.invalid").searchParams.get(key) || "";
  } catch {
    return "";
  }
}

function isValidSignature(signature, requestId, dataId, secret) {
  if (
    typeof signature !== "string"
    || typeof requestId !== "string"
    || typeof dataId !== "string"
    || typeof secret !== "string"
    || !signature
    || !requestId
    || !dataId
    || !secret
  ) return false;
  const parts = Object.fromEntries(
    signature.split(",").map((part) => {
      const separator = part.indexOf("=");
      return separator < 0 ? ["", ""] : [part.slice(0, separator).trim(), part.slice(separator + 1).trim()];
    })
  );
  if (!parts.ts || !parts.v1 || !/^\d+$/.test(parts.ts) || !/^[a-f0-9]{64}$/i.test(parts.v1)) return false;

  const manifest = `id:${dataId};request-id:${requestId};ts:${parts.ts};`;
  const expected = createHmac("sha256", secret).update(manifest).digest();
  const received = Buffer.from(parts.v1, "hex");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

async function getPayment(paymentId) {
  const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN;
  if (!accessToken) throw new Error("A integração de pagamento não está configurada.");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Mercado Pago respondeu com HTTP ${response.status}.`);
    return response.json();
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = async function mercadoPagoWebhook(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).end();
  }

  const type = queryValue(req, "type") || (req.body && req.body.type) || "";
  const topic = queryValue(req, "topic") || "";
  if (type !== "payment" && topic !== "payment") return res.status(200).json({ received: true });

  const paymentId = queryValue(req, "data.id") ||
    (req.body && req.body.data && String(req.body.data.id || ""));
  if (!/^\d{1,30}$/.test(paymentId)) return res.status(400).json({ error: "Notificação de pagamento inválida." });

  const signatureSecret = process.env.MERCADOPAGO_WEBHOOK_SECRET;
  if (!isValidSignature(
    req.headers["x-signature"],
    req.headers["x-request-id"],
    paymentId,
    signatureSecret
  )) {
    return res.status(401).json({ error: "Assinatura da notificação inválida." });
  }

  try {
    const payment = await getPayment(paymentId);
    if (!payment || typeof payment.external_reference !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payment.external_reference)) {
      return res.status(200).json({ received: true });
    }

    const status = String(payment.status || "");
    const update = {
      payment_status: status || "unknown",
      payment_id: String(payment.id || paymentId),
      payment_method: String(payment.payment_method_id || "Mercado Pago").slice(0, 60)
    };
    if (status === "approved") update.status = "paid";
    if (["cancelled", "canceled", "refunded", "charged_back"].includes(status)) {
      update.status = "canceled";
    }
    await updatePayment(payment.external_reference, update);
    return res.status(200).json({ received: true });
  } catch (error) {
    console.error("[ALUZ] Falha ao processar a notificação do Mercado Pago.");
    return res.status(503).json({ error: "Não foi possível processar a notificação agora." });
  }
};
