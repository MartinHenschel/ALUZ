const { randomUUID } = require("node:crypto");
const { getSupabaseConfig, insertOrder } = require("../lib/order-store");

const PRODUCTS = {
  "Camiseta Ying Yang ALUZ": { price: 130, sizes: [], colors: [] },
  "Boné ALUZ": { price: 140, sizes: [], colors: [] },
  "Polo ALUZ": { price: 220, sizes: ["P", "M", "G", "GG"], colors: ["Preto", "Branco"] }
};

const SHIPPING_RATES = {
  sameState: 18,
  sul: 25,
  sudeste: 35,
  centroOeste: 45,
  nordeste: 55,
  norte: 65
};
const SHIPPING_ORIGIN_UF = "SC";
const FREE_SHIPPING_ABOVE = 0;

const UF_REGION = {
  PR: "sul", SC: "sul", RS: "sul",
  SP: "sudeste", RJ: "sudeste", MG: "sudeste", ES: "sudeste",
  DF: "centroOeste", GO: "centroOeste", MT: "centroOeste", MS: "centroOeste",
  BA: "nordeste", SE: "nordeste", AL: "nordeste", PE: "nordeste", PB: "nordeste", RN: "nordeste", CE: "nordeste", PI: "nordeste", MA: "nordeste",
  AM: "norte", PA: "norte", AC: "norte", RO: "norte", RR: "norte", AP: "norte", TO: "norte"
};

const cleanText = (value, maxLength) =>
  typeof value === "string" ? value.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, maxLength) : "";

function isValidCpf(value) {
  if (!/^\d{11}$/.test(value) || /^(\d)\1{10}$/.test(value)) return false;
  for (let length = 9; length <= 10; length++) {
    let sum = 0;
    for (let index = 0; index < length; index++) sum += Number(value[index]) * (length + 1 - index);
    if (((sum * 10) % 11) % 10 !== Number(value[length])) return false;
  }
  return true;
}

function getCustomer(input) {
  const customer = {
    name: cleanText(input && input.name, 80),
    surname: cleanText(input && input.surname, 80),
    cpf: typeof (input && input.cpf) === "string" ? input.cpf.replace(/\D/g, "") : "",
    email: cleanText(input && input.email, 120),
    phone: typeof (input && input.phone) === "string" ? input.phone.replace(/\D/g, "") : "",
    street: cleanText(input && input.street, 120),
    number: cleanText(input && input.number, 20),
    complement: cleanText(input && input.complement, 80),
    neighborhood: cleanText(input && input.neighborhood, 100)
  };

  if (!customer.name || !customer.surname) return { error: "Informe seu nome e sobrenome." };
  if (!isValidCpf(customer.cpf)) return { error: "CPF inválido. Confira os números." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(customer.email)) return { error: "E-mail inválido. Confira o endereço." };
  if (customer.phone.length < 10 || customer.phone.length > 11 || Number(customer.phone.slice(0, 2)) < 11) {
    return { error: "Telefone inválido. Informe o DDD e o número." };
  }
  if (customer.street.length < 3 || !/\d|^s\/?n$|sem n[úu]mero/i.test(customer.number) || customer.neighborhood.length < 2) {
    return { error: "Confira o endereço, número e bairro para entrega." };
  }
  return { customer };
}

function getSiteUrl() {
  if (!process.env.SITE_URL) return null;
  try {
    const url = new URL(process.env.SITE_URL);
    if (
      (url.protocol !== "https:" && url.hostname !== "localhost") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "/" && url.pathname !== "")
    ) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function sendError(res, status, message) {
  return res.status(status).json({ error: message });
}

module.exports = async function createPreference(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return sendError(res, 405, "Método não permitido.");
  }

  if (Number(req.headers["content-length"]) > 16384) {
    return sendError(res, 413, "Pedido muito grande.");
  }

  const siteUrl = getSiteUrl();
  if (!process.env.MERCADOPAGO_ACCESS_TOKEN || !siteUrl) {
    console.error("[ALUZ] Configure MERCADOPAGO_ACCESS_TOKEN e SITE_URL no ambiente da Vercel.");
    return sendError(res, 503, "O pagamento ainda não está configurado. Fale com a loja pelo WhatsApp.");
  }
  try {
    getSupabaseConfig();
  } catch {
    console.error("[ALUZ] Configure SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY no ambiente da Vercel.");
    return sendError(res, 503, "O registro de pedidos ainda não está configurado. Fale com a loja pelo WhatsApp.");
  }

  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).origin !== siteUrl) return sendError(res, 403, "Origem da solicitação não permitida.");
    } catch {
      return sendError(res, 403, "Origem da solicitação inválida.");
    }
  }
  if (String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase() !== "application/json") {
    return sendError(res, 415, "Formato de solicitação não permitido.");
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return sendError(res, 400, "Dados do pedido inválidos.");
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return sendError(res, 400, "Dados do pedido inválidos.");
  }

  const { items, cep } = body;
  if (!Array.isArray(items) || items.length < 1 || items.length > 30) {
    return sendError(res, 400, "O carrinho está vazio ou contém itens demais.");
  }
  if (typeof cep !== "string" || !/^\d{8}$/.test(cep)) {
    return sendError(res, 400, "CEP inválido. Calcule o frete novamente.");
  }

  const customerResult = getCustomer(body.customer);
  if (customerResult.error) return sendError(res, 400, customerResult.error);
  const customer = customerResult.customer;

  let units = 0;
  let subtotal = 0;
  const preferenceItems = [];
  const orderItems = [];
  for (const item of items) {
    const product = item && PRODUCTS[item.name];
    const size = item && typeof item.size === "string" ? item.size : "";
    const color = item && typeof item.color === "string" ? item.color : "";
    const quantity = Number(item && item.qty);
    if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      return sendError(res, 400, "Um dos produtos ou quantidades do carrinho é inválido.");
    }
    if ((product.sizes.length ? !product.sizes.includes(size) : Boolean(size)) ||
        (product.colors.length ? !product.colors.includes(color) : Boolean(color))) {
      return sendError(res, 400, "Confira o tamanho e a cor dos produtos no carrinho.");
    }
    units += quantity;
    if (units > 30) return sendError(res, 400, "O carrinho excede o limite de unidades por pedido.");

    subtotal += product.price * quantity;
    const variant = [size && `Tam. ${size}`, color].filter(Boolean).join(" / ");
    preferenceItems.push({
      title: `${item.name}${variant ? ` — ${variant}` : ""}`,
      quantity,
      currency_id: "BRL",
      unit_price: product.price
    });
    orderItems.push({
      name: item.name,
      size,
      color,
      quantity,
      unit_price_cents: Math.round(product.price * 100)
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  let postalAddress;
  try {
    const response = await fetch(`https://viacep.com.br/ws/${cep}/json/`, { signal: controller.signal });
    const result = await response.json();
    if (!response.ok || result.erro || !result.uf || !result.localidade) {
      return sendError(res, 400, "CEP não encontrado. Confira os números.");
    }
    const rate = result.uf === SHIPPING_ORIGIN_UF ? SHIPPING_RATES.sameState : SHIPPING_RATES[UF_REGION[result.uf]];
    if (rate === undefined) return sendError(res, 400, "Não foi possível calcular o frete para esse CEP.");
    postalAddress = {
      city: result.localidade,
      state: result.uf,
      shipping: FREE_SHIPPING_ABOVE > 0 && subtotal >= FREE_SHIPPING_ABOVE ? 0 : rate,
      neighborhood: customer.neighborhood
    };
  } catch (error) {
    console.error("[ALUZ] Falha ao consultar o CEP para o checkout.", error);
    return sendError(res, 502, "Não foi possível validar o CEP agora. Tente novamente.");
  } finally {
    clearTimeout(timeout);
  }

  const address = {
    zip_code: cep,
    street_name: customer.street,
    street_number: customer.number,
    city_name: postalAddress.city,
    state_name: postalAddress.state
  };
  preferenceItems.push({
    title: `Frete para ${cep}`,
    quantity: 1,
    currency_id: "BRL",
    unit_price: postalAddress.shipping
  });

  const returnUrl = `${siteUrl}/?checkout_return=1#carrinho`;
  const orderId = randomUUID();
  const preferenceBody = {
    items: preferenceItems,
    payer: {
      name: customer.name,
      surname: customer.surname,
      email: customer.email,
      phone: {
        area_code: customer.phone.slice(0, 2),
        number: customer.phone.slice(2)
      },
      identification: {
        type: "CPF",
        number: customer.cpf
      },
      address: {
        street_name: customer.street,
        street_number: customer.number,
        zip_code: cep
      }
    },
    shipments: {
      receiver_address: {
        ...address,
        floor: "",
        apartment: customer.complement,
        neighborhood: postalAddress.neighborhood
      }
    },
    back_urls: {
      success: returnUrl,
      pending: returnUrl,
      failure: returnUrl
    },
    auto_return: "approved",
    notification_url: `${siteUrl}/api/mercadopago-webhook`,
    external_reference: orderId,
    statement_descriptor: "ALUZ"
  };

  const paymentController = new AbortController();
  const paymentTimeout = setTimeout(() => paymentController.abort(), 12000);
  try {
    const response = await fetch("https://api.mercadopago.com/checkout/preferences", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.MERCADOPAGO_ACCESS_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(preferenceBody),
      signal: paymentController.signal
    });
    const result = await response.json();
    if (!response.ok || typeof result.init_point !== "string") {
      console.error(`[ALUZ] Mercado Pago recusou a preferência (HTTP ${response.status}).`);
      return sendError(res, 502, "O Mercado Pago não conseguiu iniciar o pagamento. Tente novamente.");
    }
    try {
      await insertOrder({
        id: orderId,
        customer: {
          name: `${customer.name} ${customer.surname}`,
          email: customer.email,
          phone: customer.phone
        },
        items: orderItems,
        shipping_address: {
          cep,
          street: customer.street,
          number: customer.number,
          complement: customer.complement,
          neighborhood: postalAddress.neighborhood,
          city: postalAddress.city,
          state: postalAddress.state
        },
        subtotal_cents: Math.round(subtotal * 100),
        shipping_cents: Math.round(postalAddress.shipping * 100),
        total_cents: Math.round((subtotal + postalAddress.shipping) * 100),
        status: "created",
        payment_status: "pending",
        payment_method: "Mercado Pago",
        preference_id: String(result.id || "")
      });
    } catch {
      console.error("[ALUZ] Não foi possível registrar o pedido antes de liberar o checkout.");
      return sendError(res, 503, "Não foi possível registrar seu pedido agora. Tente novamente ou fale com a loja pelo WhatsApp.");
    }
    return res.status(200).json({ init_point: result.init_point });
  } catch (error) {
    console.error("[ALUZ] Falha ao criar a preferência de pagamento.", error);
    return sendError(res, 502, "Não foi possível conectar ao Mercado Pago. Tente novamente.");
  } finally {
    clearTimeout(paymentTimeout);
  }
};
