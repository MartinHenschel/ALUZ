const STATUS_LABELS = {
  created: "Criado",
  paid: "Pago",
  production: "Em produção",
  shipped: "Enviado",
  delivered: "Entregue",
  canceled: "Cancelado"
};
const PAGE_SIZE = 10;
const selectedOrders = new Set();
const state = { status: "all", search: "", page: 1, pages: 1, total: 0, statuses: [] };
const rows = document.querySelector("[data-order-rows]");
const createDialog = document.querySelector("[data-create-dialog]");
const createForm = document.querySelector("[data-create-form]");
const formError = document.querySelector("[data-form-error]");
const detailDialog = document.querySelector("[data-detail-dialog]");
const statusDialog = document.querySelector("[data-status-dialog]");
const statusForm = document.querySelector("[data-status-form]");
const printConfigDialog = document.querySelector("[data-print-config-dialog]");
const printConfigForm = document.querySelector("[data-print-config-form]");
const feedback = document.querySelector("[data-feedback]");
const syncStatusElement = document.querySelector("[data-sync-status]");
let searchTimer;
let activeOrder = null;
let lastSyncChanges = null;

const escapeHTML = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[char]));
const money = (cents) => (Number(cents || 0) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const displayDate = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleDateString("pt-BR");
};
const displayDateTime = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
};
const PAYMENT_LABELS = {
  approved: "Confirmado", authorized: "Autorizado", pending: "Pendente", in_process: "Em análise",
  in_mediation: "Em disputa", rejected: "Recusado", cancelled: "Cancelado", canceled: "Cancelado",
  refunded: "Reembolsado", charged_back: "Contestado (chargeback)", expired: "Expirado"
};
const paymentLabel = (status) => PAYMENT_LABELS[status] || (status ? status : "Pendente");
const orderAddress = (order) => order.shippingAddress || order.notes || "";
const statusClass = (status) => `status-${STATUS_LABELS[status] ? status : "custom"}`;
const statusPill = (status) => `<span class="status-pill ${statusClass(status)}">${escapeHTML(STATUS_LABELS[status] || state.statuses.find((item) => item.key === status)?.label || "Status")}</span>`;

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers }
  });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("O aplicativo retornou uma resposta inválida.");
  }
  if (!response.ok) throw new Error(result.error || `Falha ao carregar os dados (HTTP ${response.status}).`);
  return result;
}

function showFeedback(message, isError = false) {
  feedback.textContent = message;
  feedback.classList.toggle("error", isError);
  window.clearTimeout(showFeedback.timer);
  if (message) showFeedback.timer = window.setTimeout(() => { feedback.textContent = ""; }, 4500);
}

function renderSyncStatus(result) {
  const badge = syncStatusElement;
  if (result.configured === null) {
    badge.textContent = "Sincronizando…";
    badge.title = "A primeira sincronização ainda está em andamento.";
    badge.dataset.state = "";
  } else if (!result.configured) {
    badge.textContent = "Sincronização online não configurada";
    badge.title = "Configure a conexão no arquivo dados/sincronizacao.json.";
    badge.dataset.state = "offline";
  } else if (!result.ok) {
    const connection = result.kind === "connection";
    badge.textContent = connection ? "Sem conexão online" : "Erro na sincronização";
    badge.title = result.error || "Falha na sincronização.";
    badge.dataset.state = connection ? "offline" : "error";
  } else {
    const time = result.syncedAt
      ? new Date(result.syncedAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })
      : "";
    badge.textContent = `Online · atualizado às ${time}` +
      (result.skipped ? ` · ${result.skipped} pedido(s) ignorado(s)` : "");
    badge.title = result.skipped
      ? `Pedidos com dados inválidos foram ignorados (veja a janela preta). Último: ${result.lastSkipped}`
      : "Pedidos sincronizados com o serviço online.";
    badge.dataset.state = result.skipped ? "warning" : "online";
  }
}

// A sincronização roda em segundo plano no app.py; aqui só lemos o resultado.
async function pollSync() {
  try {
    const result = await api("/api/sync");
    renderSyncStatus(result);
    const changed = lastSyncChanges === null ? result.changes > 0 : result.changes !== lastSyncChanges;
    lastSyncChanges = result.changes;
    if (changed) await refresh();
  } catch (error) {
    syncStatusElement.textContent = "Aplicativo local indisponível";
    syncStatusElement.title = error.message;
    syncStatusElement.dataset.state = "error";
  }
}

async function loadSummary() {
  const data = await api("/api/summary");
  document.querySelector('[data-metric="total"]').textContent = data.total.toLocaleString("pt-BR");
  document.querySelector('[data-metric="created"]').textContent = (data.counts.created || 0).toLocaleString("pt-BR");
  document.querySelector('[data-metric="active"]').textContent = data.active.toLocaleString("pt-BR");
  document.querySelector('[data-metric="revenue"]').textContent = money(data.revenueCents);
  document.querySelector('[data-count="all"]').textContent = data.total;
  Object.entries(data.counts).forEach(([status, count]) => {
    const element = document.querySelector(`[data-count="${status}"]`);
    if (element) element.textContent = count;
  });
}

function statusOptions(selected = "", includePlaceholder = false) {
  const placeholder = includePlaceholder ? '<option value="">Alterar status...</option>' : "";
  return placeholder + state.statuses.map((status) =>
    `<option value="${escapeHTML(status.key)}" ${selected === status.key ? "selected" : ""}>${escapeHTML(status.label)}</option>`
  ).join("");
}

async function loadStatuses() {
  const data = await api("/api/statuses");
  state.statuses = data.statuses;
  for (const key of Object.keys(STATUS_LABELS)) delete STATUS_LABELS[key];
  state.statuses.forEach((status) => { STATUS_LABELS[status.key] = status.label; });
  document.querySelector("[data-status-tabs]").innerHTML = [
    { key: "all", label: "Todos" },
    ...state.statuses.map((status) => ({ key: status.key, label: status.label }))
  ].map((status, index) => `
    <button class="tab${state.status === status.key || (index === 0 && state.status === "all") ? " active" : ""}"
      type="button" role="tab" aria-selected="${state.status === status.key || (index === 0 && state.status === "all")}"
      data-filter="${escapeHTML(status.key)}">${escapeHTML(status.label)} <span data-count="${escapeHTML(status.key)}">0</span></button>
  `).join("");
  document.querySelector("[data-bulk-status]").innerHTML = statusOptions("", true);
  const createStatus = document.querySelector("[data-create-status]");
  const previousCreateStatus = createStatus.value;
  createStatus.innerHTML = statusOptions(previousCreateStatus || "created");
}

function renderCustomStatuses() {
  const list = document.querySelector("[data-custom-status-list]");
  const customStatuses = state.statuses.filter((status) => status.custom);
  list.innerHTML = customStatuses.length
    ? customStatuses.map((status) => `
      <div class="custom-status-item">
        <span>${statusPill(status.key)}</span>
        <button type="button" class="button button-danger" data-remove-status="${escapeHTML(status.key)}">Remover</button>
      </div>`).join("")
    : '<p class="status-empty">Nenhum status personalizado cadastrado.</p>';
}

function renderOrder(order) {
  const payment = order.paymentMethod || "—";
  const delivery = order.trackingCode
    ? `${order.deliveryMethod || "Entrega"} · ${order.trackingCode}`
    : order.deliveryMethod || "—";
  return `<tr>
    <td class="check-cell"><input type="checkbox" aria-label="Selecionar pedido ${order.number}" data-select-order="${order.id}" ${selectedOrders.has(order.id) ? "checked" : ""}></td>
    <td><span class="order-number">#${order.number}</span></td>
    <td>${displayDate(order.createdAt)}</td>
    <td><span class="customer-name">${escapeHTML(order.customer)}</span><span class="customer-contact">${escapeHTML(order.phone || order.email || "Sem contato")}</span></td>
    <td>${escapeHTML(payment)}<span class="item-subtitle">${escapeHTML(paymentLabel(order.paymentStatus))}</span></td>
    <td><span class="item-title" title="${escapeHTML(delivery)}">${escapeHTML(delivery)}</span></td>
    <td class="order-total">${money(order.totalCents)}</td>
    <td>${statusPill(order.status)}${order.status !== "canceled" && ["refunded", "charged_back", "cancelled", "canceled", "in_mediation"].includes(order.paymentStatus) ? '<strong style="display:block;color:#b42318">⚠ Não enviar</strong>' : ""}</td>
    <td><div class="action-group">
      <button type="button" class="row-action" aria-label="Ver pedido ${order.number}" title="Ver detalhes" data-view-order="${order.id}">Ver</button>
      <button type="button" class="row-action delete" aria-label="Excluir pedido ${order.number}" title="Excluir pedido" data-delete-order="${order.id}">Excluir</button>
    </div></td>
  </tr>`;
}

async function loadOrders() {
  const query = new URLSearchParams({
    status: state.status,
    search: state.search,
    page: String(state.page)
  });
  try {
    const data = await api(`/api/orders?${query}`);
    state.page = data.page;
    state.pages = data.pages;
    state.total = data.total;
    rows.innerHTML = data.orders.map(renderOrder).join("");
    document.querySelector("[data-empty]").hidden = data.orders.length > 0;
    document.querySelector(".table-wrap").hidden = data.orders.length === 0;
    document.querySelector("[data-results-summary]").textContent =
      `${data.total} ${data.total === 1 ? "pedido" : "pedidos"}${state.search ? " encontrados" : ""}`;
    document.querySelector("[data-page-indicator]").textContent = `${data.page} de ${data.pages}`;
    document.querySelector("[data-previous]").disabled = data.page <= 1;
    document.querySelector("[data-next]").disabled = data.page >= data.pages;
    const pageIds = data.orders.map((order) => order.id);
    const selectAll = document.querySelector("[data-select-page]");
    selectAll.checked = pageIds.length > 0 && pageIds.every((id) => selectedOrders.has(id));
    selectAll.indeterminate = pageIds.some((id) => selectedOrders.has(id)) && !selectAll.checked;
    updateBulkToolbar();
  } catch (error) {
    showFeedback(error.message, true);
  }
}

function updateBulkToolbar() {
  const toolbar = document.querySelector("[data-bulk-toolbar]");
  toolbar.hidden = selectedOrders.size === 0;
  document.querySelector("[data-selected-count]").textContent =
    `${selectedOrders.size} ${selectedOrders.size === 1 ? "pedido selecionado" : "pedidos selecionados"}`;
}

async function refresh() {
  await loadStatuses();
  await Promise.all([loadOrders(), loadSummary()]);
}

function setActiveFilter(filter) {
  state.status = filter;
  state.page = 1;
  document.querySelectorAll("[data-filter]").forEach((tab) => {
    const active = tab.dataset.filter === filter;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  selectedOrders.clear();
  refresh();
}

function openCreateDialog() {
  createForm.reset();
  document.querySelector("[data-item-rows]").replaceChildren();
  addItemRow();
  createForm.elements.shipping.value = "0";
  formError.hidden = true;
  createDialog.showModal();
  createForm.elements.customer.focus();
}

function openStatusDialog() {
  document.querySelector("[data-status-error]").hidden = true;
  renderCustomStatuses();
  statusDialog.showModal();
  statusForm.elements.label.focus();
}

function openPrintConfig() {
  printConfigForm.reset();
  printConfigDialog.showModal();
  printConfigForm.elements.title.focus();
}

function addItemRow() {
  const row = document.createElement("div");
  row.className = "order-item-row";
  row.dataset.orderItem = "";
  row.innerHTML = `
    <label class="field">Produto<input data-item-name required maxlength="180" placeholder="Ex.: Polo ALUZ preta — M"></label>
    <label class="field">Qtd.<input data-item-quantity type="number" min="1" max="1000" value="1" required></label>
    <label class="field">Preço unitário (R$)<input data-item-price type="number" min="0.01" step="0.01" required></label>
    <button class="remove-item-button" type="button" data-remove-item aria-label="Remover produto">×</button>`;
  document.querySelector("[data-item-rows]").appendChild(row);
}

async function showOrder(orderId) {
  try {
    const order = await api(`/api/orders/${orderId}`);
    activeOrder = order;
    const lines = (order.lines || []).map((line) => `
      <div class="detail-line"><span>${escapeHTML(line.name)} × ${line.quantity}</span><strong>${money(line.unitPriceCents * line.quantity)}</strong></div>
    `).join("");
    const history = (order.history || []).map((entry) => `
      <li><span>${entry.oldStatus ? `${escapeHTML(entry.oldStatusLabel || STATUS_LABELS[entry.oldStatus] || entry.oldStatus)} → ` : ""}<strong>${escapeHTML(entry.newStatusLabel || STATUS_LABELS[entry.newStatus] || entry.newStatus)}</strong></span><time>${displayDateTime(entry.changedAt)}</time></li>
    `).join("");
    const emailLines = (order.emails || []).map((email) => `
      <li><span>${escapeHTML(email.label)}${email.error ? ` — ${escapeHTML(email.error)}` : ""}</span><strong>${email.sent ? "Enviado" : email.error ? "Falhou" : "Na fila"}</strong></li>
    `).join("");
    detailDialog.innerHTML = `
      <div class="detail-content">
        <div class="detail-top">
          <div><p class="eyebrow">DETALHES DO PEDIDO</p><h2 id="detail-title">Pedido #${order.number}</h2><span class="detail-date">Criado em ${displayDateTime(order.createdAt)}</span></div>
          ${statusPill(order.status)}
        </div>
        <div class="detail-grid">
          <section class="detail-block"><h3>Cliente</h3><p><strong>${escapeHTML(order.customer)}</strong></p><p>${escapeHTML(order.phone || "Telefone não informado")}</p><p>${escapeHTML(order.email || "E-mail não informado")}</p></section>
          <section class="detail-block"><h3>Pagamento e entrega</h3><p>Pagamento: ${escapeHTML(order.paymentMethod || "Não informado")} (${escapeHTML(paymentLabel(order.paymentStatus))})</p><p>Entrega: ${escapeHTML(order.deliveryMethod || "Não informado")}</p><p>Rastreio: ${escapeHTML(order.trackingCode || "Não informado")}</p></section>
        </div>
        <section class="detail-block"><h3>Itens do pedido</h3>${lines}<div class="detail-line"><span>Frete</span><strong>${money(order.shippingCents)}</strong></div><div class="detail-total"><span>Total</span><span>${money(order.totalCents)}</span></div></section>
        ${order.shippingAddress ? `<section class="detail-block" style="margin-top:12px"><h3>Endereço de entrega</h3><p>${escapeHTML(order.shippingAddress)}</p></section>` : ""}
        ${order.notes ? `<section class="detail-block" style="margin-top:12px"><h3>${order.shippingAddress ? "Observações" : "Endereço / observações"}</h3><p>${escapeHTML(order.notes)}</p></section>` : ""}
        <div class="detail-controls">
          <label class="detail-field">Status<select class="detail-status-select" data-detail-status>${statusOptions(order.status)}</select></label>
          <label class="detail-field">Código de rastreio<input class="detail-tracking-input" data-detail-tracking maxlength="80" value="${escapeHTML(order.trackingCode)}" placeholder="Opcional"></label>
          <button type="button" class="button button-primary" data-save-detail="${order.id}">Salvar alterações</button>
        </div>
        <section class="detail-block" style="margin-top:14px"><h3>Histórico de status</h3><ul class="detail-timeline">${history || "<li>Sem histórico</li>"}</ul></section>
        ${emailLines ? `<section class="detail-block" style="margin-top:12px"><h3>E-mails ao cliente</h3><ul class="detail-timeline">${emailLines}</ul></section>` : ""}
        <div class="detail-actions">
          <button type="button" class="button button-danger" data-delete-order="${order.id}">Excluir pedido</button>
        <div class="print-actions">
          <button type="button" class="button button-outline" data-print-kind="order">Pedido</button>
          <button type="button" class="button button-outline" data-custom-print>Imprimir personalizado</button>
          <button type="button" class="button button-outline" data-print-kind="label">Etiqueta</button>
          <button type="button" class="button button-outline" data-print-kind="picking">Separação</button>
          <button type="button" class="button button-outline" data-close-detail>Fechar</button>
        </div>
        </div>
      </div>`;
    detailDialog.showModal();
  } catch (error) {
    showFeedback(error.message, true);
  }
}

function openPrintWindow(title, content) {
  const printWindow = window.open("", "_blank");
  if (!printWindow) {
    showFeedback("O navegador bloqueou a janela de impressão. Permita pop-ups para este aplicativo.", true);
    return null;
  }
  writePrintWindow(printWindow, title, content);
  return printWindow;
}

function writePrintWindow(printWindow, title, content) {
  printWindow.opener = null;
  printWindow.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${escapeHTML(title)} | ALUZ</title><style>
    *{box-sizing:border-box}body{max-width:760px;margin:36px auto;padding:0 28px;color:#172033;font:14px/1.5 Arial,sans-serif}
    header{display:flex;justify-content:space-between;padding-bottom:14px;border-bottom:2px solid #111a31;font-size:13px}
    header strong,.brand{font-size:20px;letter-spacing:2px}h1{margin:28px 0 18px;font-size:22px}
    h2{font-size:14px}section{margin:20px 0}table{width:100%;margin:20px 0;border-collapse:collapse}
    th,td{padding:10px 8px;border-bottom:1px solid #dfe3e9;text-align:left}th{background:#f4f6f9;font-size:11px}
    td:nth-child(2),th:nth-child(2){width:70px;text-align:center}.total{text-align:right;line-height:2}.signature{margin-top:54px}
    .label-box{max-width:440px;margin:30px auto;padding:24px;border:2px solid #111}.label-box h1{margin:28px 0 6px;font-size:14px}
    .label-box h2{font-size:22px}.label-box>strong{display:block;margin-top:30px;font-size:16px}.label-box hr{margin-top:24px}
    .check-column{width:50px;text-align:center!important}.signature-line{margin-top:60px;border-top:1px solid #222;padding-top:5px;text-align:center;font-size:11px}
    @media print{body{margin:0 auto;padding:0}.label-box{max-width:none;min-height:260px}}
  </style></head><body>${content}</body></html>`);
  printWindow.document.close();
  window.setTimeout(() => {
    try { printWindow.focus(); printWindow.print(); } catch { /* janela fechada */ }
  }, 300);
}

function printOrderDocument(order, kind, options = {}) {
  const customer = escapeHTML(order.customer);
  const number = `#${order.number}`;
  const address = escapeHTML(orderAddress(order) || "Endereço não informado");
  const observations = escapeHTML(order.shippingAddress ? order.notes : "");
  const items = (order.lines || []).map((line) => `
    <tr><td>${escapeHTML(line.name)}</td><td>${line.quantity}</td>${kind === "order" ? `<td>${money(line.unitPriceCents * line.quantity)}</td>` : ""}</tr>
  `).join("");
  const titles = {
    order: "Resumo do pedido",
    label: "Etiqueta de envio",
    declaration: "Declaração de conteúdo",
    picking: "Lista de separação"
  };
  if (kind === "custom") {
    const title = escapeHTML(options.title || "Pedido ALUZ");
    const sections = [];
    if (options.customer) {
      sections.push(`<section><h2>Cliente</h2><p><strong>${customer}</strong></p><p>${escapeHTML(order.phone || "Telefone não informado")} · ${escapeHTML(order.email || "E-mail não informado")}</p></section>`);
    }
    if (options.items) {
      const itemRows = (order.lines || []).map((line) => `
        <tr><td>${escapeHTML(line.name)}</td><td>${line.quantity}</td>${options.prices ? `<td>${money(line.unitPriceCents * line.quantity)}</td>` : ""}</tr>
      `).join("");
      sections.push(`<table><thead><tr><th>Produto</th><th>Qtd.</th>${options.prices ? "<th>Valor</th>" : ""}</tr></thead><tbody>${itemRows}</tbody></table>`);
    }
    if (options.prices) {
      sections.push(`<p class="total">Subtotal: ${money(order.subtotalCents)}<br>Frete: ${money(order.shippingCents)}<br><strong>Total: ${money(order.totalCents)}</strong></p>`);
    }
    if (options.payment) sections.push(`<p>Pagamento: ${escapeHTML(order.paymentMethod || "Não informado")} · Status: ${escapeHTML(STATUS_LABELS[order.status] || order.status)}</p>`);
    if (options.delivery) sections.push(`<p>Entrega: ${escapeHTML(order.deliveryMethod || "Não informado")} · Rastreio: ${escapeHTML(order.trackingCode || "Não informado")}</p>`);
    if (options.notes) sections.push(`<section><h2>Endereço / observações</h2><p>${address}</p>${observations ? `<p>${observations}</p>` : ""}</section>`);
    const content = `<header><strong>ALUZ</strong><span>Pedido ${number}</span></header><h1>${title}</h1>${sections.join("")}`;
    openPrintWindow(`${title} ${number}`, content);
    return;
  }
  let content = "";
  if (kind === "label") {
    content = `<div class="label-box"><div class="brand">ALUZ</div><h1>DESTINATÁRIO</h1><h2>${customer}</h2><p>${address}</p><p>${escapeHTML(order.phone || "")}</p><strong>PEDIDO ${number}</strong><hr><small>Remetente: ALUZ</small></div>`;
  } else {
    content = `<header><strong>ALUZ</strong><span>Pedido ${number}</span></header>
      <h1>${titles[kind]}</h1>
      <section><h2>Cliente</h2><p>${customer}</p>${kind === "order" ? `<p>${escapeHTML(order.email || "")} · ${escapeHTML(order.phone || "")}</p><p>${address}</p>` : ""}</section>
      <table><thead><tr><th>Produto</th><th>Qtd.</th>${kind === "order" ? "<th>Valor</th>" : ""}</tr></thead><tbody>${items}</tbody></table>
      ${kind === "order" ? `<p class="total">Subtotal: ${money(order.subtotalCents)}<br>Frete: ${money(order.shippingCents)}<br><strong>Total: ${money(order.totalCents)}</strong></p><p>Pagamento: ${escapeHTML(order.paymentMethod || "—")} · Status: ${escapeHTML(STATUS_LABELS[order.status] || order.status)}</p><p>Entrega: ${escapeHTML(order.deliveryMethod || "—")} · Rastreio: ${escapeHTML(order.trackingCode || "—")}</p>` : ""}
      ${kind === "declaration" ? `<p>Declaro que a descrição e as quantidades dos itens desta remessa conferem com o conteúdo da embalagem.</p><p>Valor declarado dos produtos: ${money(order.subtotalCents)} (frete não incluído).</p><p>Remetente: ALUZ · Destinatário: ${customer}<br>Endereço: ${address}</p><p class="signature-line">Assinatura do remetente</p>` : ""}`;
  }
  openPrintWindow(`${titles[kind]} ${number}`, content);
}

async function printPickingReport() {
  if (!selectedOrders.size) return;
  const printWindow = window.open("", "_blank");
  if (!printWindow) {
    showFeedback("O navegador bloqueou a janela de impressão. Permita pop-ups para este aplicativo.", true);
    return;
  }
  try {
    const report = await api("/api/orders/picking", {
      method: "POST",
      body: JSON.stringify({ ids: [...selectedOrders] })
    });
    const orderNumbers = report.orders.map((number) => `#${number}`).join(", ");
    const rowsHTML = report.items.map((item) => `
      <tr><td class="check-column">□</td><td>${escapeHTML(item.name)}</td><td>${item.quantity}</td><td>${item.orders.map((number) => `#${number}`).join(", ")}</td></tr>
    `).join("");
    const content = `<header><strong>ALUZ</strong><span>${report.orders.length} pedidos selecionados</span></header>
      <h1>Relatório de separação de produtos</h1>
      <p>Pedidos: ${escapeHTML(orderNumbers)}</p>
      <table><thead><tr><th></th><th>Produto</th><th>Quantidade total</th><th>Pedidos</th></tr></thead><tbody>${rowsHTML}</tbody></table>
      <p><strong>Total de unidades:</strong> ${report.items.reduce((total, item) => total + item.quantity, 0)}</p>`;
    writePrintWindow(printWindow, "Relatório de separação", content);
  } catch (error) {
    printWindow.close();
    showFeedback(error.message, true);
  }
}

document.addEventListener("click", async (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest("[data-manage-statuses]")) {
    openStatusDialog();
  } else if (target.closest("[data-close-status]")) {
    statusDialog.close();
  } else if (target.closest("[data-close-print-config]")) {
    printConfigDialog.close();
  } else if (target.closest("[data-custom-print]")) {
    openPrintConfig();
  } else if (target.closest("[data-picking-report]")) {
    printPickingReport();
  } else if (target.closest("[data-add-item]")) {
    addItemRow();
  } else if (target.closest("[data-remove-item]")) {
    const itemRows = document.querySelector("[data-item-rows]");
    const row = target.closest("[data-order-item]");
    if (itemRows.children.length > 1) row.remove();
    else {
      row.querySelector("[data-item-name]").value = "";
      row.querySelector("[data-item-quantity]").value = "1";
      row.querySelector("[data-item-price]").value = "";
    }
  } else if (target.closest("[data-new-order]")) {
    openCreateDialog();
  } else if (target.closest("[data-close-dialog]")) {
    createDialog.close();
  } else if (target.closest("[data-close-detail]")) {
    detailDialog.close();
  } else if (target.closest("[data-print-list]")) {
    window.print();
  } else if (target.closest("[data-print-kind]")) {
    if (activeOrder) printOrderDocument(activeOrder, target.closest("[data-print-kind]").dataset.printKind);
  } else if (target.closest("[data-next]") && state.page < state.pages) {
    state.page += 1;
    loadOrders();
  } else if (target.closest("[data-previous]") && state.page > 1) {
    state.page -= 1;
    loadOrders();
  } else {
    const filter = target.closest("[data-filter]");
    if (filter) {
      setActiveFilter(filter.dataset.filter);
      return;
    }
    const view = target.closest("[data-view-order]");
    if (view) {
      showOrder(Number(view.dataset.viewOrder));
      return;
    }
    const remove = target.closest("[data-delete-order]");
    if (remove) {
      const id = Number(remove.dataset.deleteOrder);
      if (!window.confirm("Excluir este pedido e seu histórico? Esta ação não pode ser desfeita.")) return;
      try {
        await api(`/api/orders/${id}`, { method: "DELETE", body: JSON.stringify({}) });
        selectedOrders.delete(id);
        if (detailDialog.open) detailDialog.close();
        showFeedback("Pedido excluído.");
        await refresh();
      } catch (error) {
        showFeedback(error.message, true);
      }
    }
    const removeStatus = target.closest("[data-remove-status]");
    if (removeStatus) {
      try {
        await api(`/api/statuses/${encodeURIComponent(removeStatus.dataset.removeStatus)}`, { method: "DELETE" });
        if (state.status === removeStatus.dataset.removeStatus) state.status = "all";
        selectedOrders.clear();
        await refresh();
        renderCustomStatuses();
        showFeedback("Status personalizado removido.");
      } catch (error) {
        showFeedback(error.message, true);
      }
    }
  }
});

document.querySelector("[data-search]").addEventListener("input", (event) => {
  window.clearTimeout(searchTimer);
  state.search = event.target.value.trim();
  state.page = 1;
  searchTimer = window.setTimeout(loadOrders, 220);
});
document.querySelector("[data-clear-search]").addEventListener("click", () => {
  const input = document.querySelector("[data-search]");
  input.value = "";
  state.search = "";
  state.page = 1;
  loadOrders();
  input.focus();
});
document.querySelector("[data-select-page]").addEventListener("change", (event) => {
  rows.querySelectorAll("[data-select-order]").forEach((checkbox) => {
    const id = Number(checkbox.dataset.selectOrder);
    if (event.target.checked) selectedOrders.add(id);
    else selectedOrders.delete(id);
    checkbox.checked = event.target.checked;
  });
  updateBulkToolbar();
});
rows.addEventListener("change", (event) => {
  const checkbox = event.target.closest("[data-select-order]");
  if (!checkbox) return;
  const id = Number(checkbox.dataset.selectOrder);
  if (checkbox.checked) selectedOrders.add(id);
  else selectedOrders.delete(id);
  updateBulkToolbar();
  const pageCheckboxes = [...rows.querySelectorAll("[data-select-order]")];
  const selectAll = document.querySelector("[data-select-page]");
  selectAll.checked = pageCheckboxes.length > 0 && pageCheckboxes.every((item) => item.checked);
  selectAll.indeterminate = pageCheckboxes.some((item) => item.checked) && !selectAll.checked;
});

document.querySelector("[data-bulk-status]").addEventListener("change", async (event) => {
  const status = event.target.value;
  if (!status || !selectedOrders.size) return;
  const ids = [...selectedOrders];
  try {
    await api("/api/orders", { method: "PATCH", body: JSON.stringify({ ids, status }) });
    selectedOrders.clear();
    event.target.value = "";
    showFeedback(`Status atualizado em ${ids.length} ${ids.length === 1 ? "pedido" : "pedidos"}.`);
    await refresh();
  } catch (error) {
    showFeedback(error.message, true);
    event.target.value = "";
  }
});
document.querySelector("[data-delete-selected]").addEventListener("click", async () => {
  if (!selectedOrders.size || !window.confirm(`Excluir ${selectedOrders.size} pedidos selecionados? Esta ação não pode ser desfeita.`)) return;
  try {
    await api("/api/orders", { method: "DELETE", body: JSON.stringify({ ids: [...selectedOrders] }) });
    const count = selectedOrders.size;
    selectedOrders.clear();
    showFeedback(`${count} ${count === 1 ? "pedido excluído" : "pedidos excluídos"}.`);
    await refresh();
  } catch (error) {
    showFeedback(error.message, true);
  }
});

statusForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const errorElement = document.querySelector("[data-status-error]");
  errorElement.hidden = true;
  const submit = statusForm.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    await api("/api/statuses", {
      method: "POST",
      body: JSON.stringify({ label: statusForm.elements.label.value })
    });
    statusForm.reset();
    await refresh();
    renderCustomStatuses();
    showFeedback("Status personalizado adicionado.");
    statusForm.elements.label.focus();
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
  } finally {
    submit.disabled = false;
  }
});

createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  formError.hidden = true;
  const submit = createForm.querySelector('[type="submit"]');
  submit.disabled = true;
  const form = new FormData(createForm);
  const payload = {
    customer: form.get("customer"),
    phone: form.get("phone"),
    email: form.get("email"),
    items: [...document.querySelectorAll("[data-order-item]")].map((row) => ({
      name: row.querySelector("[data-item-name]").value,
      quantity: row.querySelector("[data-item-quantity]").value,
      unitPrice: row.querySelector("[data-item-price]").value
    })),
    shipping: form.get("shipping"),
    paymentMethod: form.get("paymentMethod"),
    deliveryMethod: form.get("deliveryMethod"),
    trackingCode: form.get("trackingCode"),
    status: form.get("status"),
    address: form.get("address"),
    notes: form.get("notes")
  };
  try {
    await api("/api/orders", { method: "POST", body: JSON.stringify(payload) });
    createDialog.close();
    state.status = "all";
    state.search = "";
    state.page = 1;
    document.querySelector("[data-search]").value = "";
    document.querySelectorAll("[data-filter]").forEach((tab) => {
      const active = tab.dataset.filter === "all";
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
    });
    showFeedback("Pedido registrado com sucesso.");
    await refresh();
  } catch (error) {
    formError.textContent = error.message;
    formError.hidden = false;
  } finally {
    submit.disabled = false;
  }
});

printConfigForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!activeOrder) {
    printConfigDialog.close();
    showFeedback("Abra os detalhes de um pedido antes de imprimir.", true);
    return;
  }
  const form = new FormData(printConfigForm);
  const options = {
    title: form.get("title"),
    customer: form.has("customer"),
    items: form.has("items"),
    prices: form.has("prices"),
    payment: form.has("payment"),
    delivery: form.has("delivery"),
    notes: form.has("notes")
  };
  if (![options.customer, options.items, options.prices, options.payment, options.delivery, options.notes].some(Boolean)) {
    showFeedback("Selecione ao menos uma informação para imprimir.", true);
    return;
  }
  printConfigDialog.close();
  printOrderDocument(activeOrder, "custom", options);
});

detailDialog.addEventListener("click", async (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const save = target.closest("[data-save-detail]");
  if (!save) return;
  const status = detailDialog.querySelector("[data-detail-status]").value;
  const trackingCode = detailDialog.querySelector("[data-detail-tracking]").value;
  save.disabled = true;
  try {
    await api(`/api/orders/${save.dataset.saveDetail}`, {
      method: "PATCH",
      body: JSON.stringify({ status, trackingCode })
    });
    showFeedback("Pedido atualizado.");
    await refresh();
    await showOrder(Number(save.dataset.saveDetail));
  } catch (error) {
    showFeedback(error.message, true);
    save.disabled = false;
  }
});

document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    document.querySelector("[data-search]").focus();
  }
});

async function initializeDashboard() {
  await refresh();
  await pollSync();
}

initializeDashboard().catch((error) => showFeedback(error.message, true));
window.setInterval(pollSync, 10_000);