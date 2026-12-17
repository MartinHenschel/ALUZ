/**
 * ALUZ — Lógica da vitrine (js/app.js)
 *
 * Este arquivo controla toda a interatividade do site da ALUZ (streetwear underground):
 * a navegação entre as seções (com endereço próprio para cada tela), a listagem e a busca de produtos,
 * a página de detalhe de cada peça (galeria, tabela de medidas e tamanho), o carrinho de compras
 * (checkout pelo Mercado Pago ou pedido enviado pelo WhatsApp) e a animação de introdução (intro) exibida ao abrir o site.
 *
 * Os dados (produtos, WhatsApp, informações da loja, frete) ficam em js/data.js, que precisa ser carregado antes deste.
 * O HTML de cada tela é gerado via template strings e injetado no DOM definido em `index.html`;
 * todo dado que entra nesses templates passa por esc() para evitar que texto vire código.
 *
 * Main functionality:
 *  - Referenciar os elementos do DOM usados pelo site (busca, grid, detalhe, views, botões)
 *  - Navegar por URL (#produtos, #produto/<slug>, #carrinho...): botão voltar, links compartilháveis e título da aba por seção
 *  - Alternar entre as views: "Produtos", "Ensaio de Fotos", "Carrinho" e "Informações"
 *  - Renderizar a lista de produtos com filtro por texto digitado na busca
 *  - Abrir o detalhe do produto (galeria com miniaturas) e a tela de medidas, movendo o foco para o título
 *  - Carrinho: botões "Colocar no carrinho" e "Comprar já", tamanho, quantidade, frete por CEP, total e checkout pelo Mercado Pago ou WhatsApp
 *  - Montar os contatos da barra lateral e a view "Informações" a partir de SITE_INFO (renderStoreInfo)
 *  - Ensaio de Fotos: galeria vinda de `photoshoot` (data.js) e lightbox para ampliar
 *  - Métricas: trackEvent() avisa o Plausible/Google Analytics sobre as ações importantes (só mede se um desses scripts for adicionado ao index.html)
 *  - Controlar o menu hambúrguer da versão mobile (abre/fecha com botão, Esc, clique fora ou ao escolher uma seção)
 *  - Controlar a intro animada (tempo, clique/tecla para pular, memória por sessão)
 */

// ================================= STEP 1: Referências ao DOM =================================
// Todos os elementos são buscados uma única vez, aqui no topo, e reutilizados pelas funções abaixo.
// Os seletores correspondem aos ids/classes declarados em index.html.

const searchInput        = document.querySelector("#search");               // Campo de pesquisa da barra lateral (filtra os produtos)
const productGrid        = document.querySelector("#product-grid");         // Container onde a lista de produtos é desenhada
const productCount       = document.querySelector("#product-count");        // Contador "N PEÇAS" no cabeçalho do catálogo
const productDetail      = document.querySelector("#product-detail");       // Container da página de detalhe / medidas
const homeView           = document.querySelector("#home-view");             // Página inicial com ensaio e atalhos de produto
const homePhotosTrack    = document.querySelector("#home-photos-track");     // Fotos horizontais do ensaio na home
const homeProducts       = document.querySelector("#home-products");         // Cards das opções de cor da polo de um produto
const catalogView        = document.querySelector("#catalog-view");         // View "Produtos" (catálogo)
const photoshootSection  = document.querySelector("#photoshoot-section");   // View independente do ensaio de fotos
const infoView           = document.querySelector("#info-view");            // View "Informações"
const infoContent        = document.querySelector("#info-content");         // Container dos blocos da view "Informações" (preenchido por renderStoreInfo)
const sidebarContact     = document.querySelector("#sidebar-contact");      // Links de contato no fim da barra lateral (preenchido por renderStoreInfo)
const sideSectionButtons = document.querySelectorAll(".side-section-button"); // Botões de navegação da barra lateral (um por view)
const brandButton        = document.querySelector(".brand");                // Logo da marca (clicar leva de volta à Home)
const sidebar            = document.querySelector(".sidebar");              // Barra lateral (no celular vira a barra do topo; recebe a classe "menu-open")
const menuToggle         = document.querySelector(".menu-toggle");          // Botão hambúrguer (visível só em telas até 900px)
const cartToggle         = document.querySelector(".cart-toggle");          // Atalho do carrinho na barra superior mobile
const cartView           = document.querySelector("#cart-view");            // View "Carrinho"
const cartContent        = document.querySelector("#cart-content");         // Container dos itens e do resumo do pedido (preenchido por renderCart)
const cartBadge          = document.querySelector("#cart-badge");           // Contador de unidades ao lado de "Carrinho" no menu
const cartToggleBadge    = document.querySelector("#cart-toggle-badge");    // Contador de unidades no atalho mobile do carrinho

// ================================= STEP 1.1: Utilitários =================================

/**
 * Escapa os caracteres especiais de HTML (&, <, >, ") de um texto, para que ele seja exibido
 * como texto e nunca interpretado como código. É usado em todo dado que entra em `innerHTML`
 * (nome, descrição, cor etc.), o que protege o site caso os dados passem a vir de fora (planilha, painel).
 * Valores vazios (undefined/null) viram texto vazio.
 *
 * @param {*} text
 * @returns {string}
 */
const escapeHTML = (text) =>
  text == null
    ? ""
    : String(text).replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char]));
const esc = escapeHTML; // apelido curto para usar dentro das template strings

/** Formata um número como moeda brasileira (ex.: "R$ 440,00"). Fica aqui no topo porque é usada já na carga da página (view "Informações"). */
const formatBRL = (value) => value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

// Categoria do produto (sem acento, minúscula) -> forma do desenho placeholder definida no CSS (.garment-*).
// Categorias que não estão aqui (ex.: "acessório") usam a forma base (um retângulo).
const GARMENT_SHAPES = { camiseta: "shirt", polo: "polo", casaco: "jaqueta", jaqueta: "jaqueta", moletom: "jaqueta", calca: "calca" };

/**
 * Desenho placeholder de uma peça (silhueta com o texto "ALUZ"), usado quando ela não tem foto
 * ou quando o arquivo da foto não carrega.
 *
 * @param {Product} product
 * @returns {string} HTML do placeholder
 */
function garmentHTML(product) {
  const shape = GARMENT_SHAPES[normalizeText(product.category)];
  return `<div class="garment${shape ? ` garment-${shape}` : ""}" aria-hidden="true"><span class="garment-label">ALUZ</span></div>`;
}

/**
 * Unidades disponíveis de uma peça (em um tamanho, se informado). Sem `stock` no produto, não há limite (Infinity).
 * Com `stock` por tamanho: tamanho ausente conta como 0; sem tamanho escolhido ainda, vale o total da peça.
 *
 * @param {Product} product
 * @param {string} [size]
 * @returns {number}
 */
function getStock(product, size = "") {
  const stock = product.stock;
  if (stock === undefined) return Infinity;
  if (typeof stock === "number") return Math.max(0, stock);
  if (!size) return stockTotal(stock);
  return Math.max(0, Number(stock[size]) || 0);
}

/**
 * Avisa a ferramenta de métricas (Plausible ou Google Analytics 4) que algo importante aconteceu.
 * Se nenhum dos dois scripts estiver instalado no index.html, não faz nada: nada é medido nem enviado.
 *
 * Eventos usados: clique_contato, avise_drops, add_carrinho, ver_produto, pedido_whatsapp.
 *
 * @param {string} name - Nome do evento
 * @param {Object<string, string|number>} [params] - Detalhes (ex.: { produto: "Boné Jeans" })
 * @returns {void}
 */
function trackEvent(name, params = {}) {
  try {
    if (typeof window.plausible === "function") window.plausible(name, { props: params });
    if (typeof window.gtag === "function") window.gtag("event", name, params);
  } catch (error) {
    // métrica nunca pode atrapalhar a compra
  }
}

/** Maior quantidade que cabe no carrinho: o menor entre o limite geral (MAX_QTY) e o estoque. */
const getMaxQty = (product, size = "") => Math.min(MAX_QTY, getStock(product, size));


// ================================= STEP 4: Navegação entre views =================================

/**
 * Exibe uma das views do site e destaca o botão correspondente na barra lateral.
 *
 * O ensaio de fotos é uma seção do catálogo: sua opção no menu rola até a galeria, sem abrir outra tela.
 * Ao entrar no catálogo, fecha qualquer detalhe aberto e redesenha a lista.
 *
 * Args:
 * @param {"inicio"|"pronto-entrega"|"carrinho"|"ensaio-fotos"|"informacoes"} viewName - Identificador da view (valor do `data-view` dos botões)
 * @param {boolean} [updateRoute=true] - Atualiza o hash da URL junto com a view
 *
 * @returns {void}
 *
 * Side Effects:
 *  - Altera `hidden` das views
 *  - Alterna a classe `active` nos botões da barra lateral
 *  - Pode chamar closeProductDetail() e renderProducts() (que alteram o DOM)
 */
function showView(viewName, updateRoute = true) {
  const catalogMode = viewName === "pronto-entrega";
  const photoshootMode = viewName === "ensaio-fotos";
  homeView.hidden = viewName !== "inicio";
  catalogView.hidden = !catalogMode;
  photoshootSection.hidden = !photoshootMode;
  infoView.hidden = viewName !== "informacoes";
  cartView.hidden = viewName !== "carrinho";

  // Marca como ativo apenas o botão da barra lateral cuja view está aberta
  sideSectionButtons.forEach((button) => {
    const isCurrent = button.dataset.view === viewName;
    button.classList.toggle("active", isCurrent);
    if (isCurrent) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });

  // Ao abrir o catálogo: fecha qualquer detalhe e redesenha a lista
  if (catalogMode) {
    closeProductDetail(false);
    renderProducts();
    catalogView.scrollTop = 0;
  }

  // Ao abrir o carrinho: redesenha os itens (o conteúdo pode ter mudado desde a última visita)
  if (viewName === "carrinho") renderCart();

  // Mantém o endereço (#produtos, #carrinho etc.) e o título da aba em sincronia com a view aberta
  if (updateRoute && VIEW_ROUTES[viewName]) setRoute(VIEW_ROUTES[viewName]);
}

/** Leva o foco ao título da tela visível (teclado e leitores de tela). */
function focusViewTitle() {
  const title = document.querySelector("main > section:not([hidden]) h1");
  if (!title) return;
  title.setAttribute("tabindex", "-1");
  title.focus({ preventScroll: true });
}

/** Troca de tela por ação do visitante. A busca usa showView() direto, para não perder o foco do campo. */
function goToView(viewName) {
  showView(viewName);
  focusViewTitle();
}

/** true quando o clique pede nova aba ou janela: nesse caso o navegador cuida do link. */
const isModifiedClick = (event) => event.ctrlKey || event.metaKey || event.shiftKey;

/**
 * Fecha a página de detalhe (ou de medidas) e volta para a lista de produtos.
 *
 * Desfaz tudo o que openProductDetail() / openMeasures() ligaram: esconde o painel de detalhe,
 * remove o modo "measure-view" e o título extra de medidas, mostra novamente a grade de produtos
 * e o cabeçalho padrão do catálogo ("PRODUTOS" + contador).
 *
 * @returns {void}
 *
 * Side Effects:
 *  - Altera `hidden`/classes de `productDetail` e `productGrid`
 *  - Remove o elemento `.measure-heading` do DOM, se existir
 *  - Reexibe `.catalog-heading`
 */
function closeProductDetail(updateRoute = true) {
  productDetail.hidden = true;
  productDetail.classList.remove("visible");
  productGrid.hidden = false;
  catalogView.classList.remove("measure-view");
  catalogView.querySelector(".measure-heading")?.remove(); // "?." evita erro quando o título de medidas não existe
  catalogView.querySelector(".catalog-heading").hidden = false;
  if (updateRoute) setRoute("produtos"); // voltou para a lista: o endereço deixa de apontar para a peça
}

// ================================= STEP 4.1: Navegação por URL (hash) =================================
// Cada tela tem um endereço próprio, o que faz o botão "voltar" do navegador funcionar e permite
// compartilhar o link de uma peça:
//   #inicio   #produtos   #carrinho   #ensaio   #informacoes   #produto/<slug>   #medidas/<slug>
// Sem hash (página aberta pelo endereço puro) o site abre na Home.

const SITE_NAME = "ALUZ";

// Nome da view (valor de data-view nos botões) -> trecho do endereço, e o inverso
const VIEW_ROUTES = { "inicio": "inicio", "pronto-entrega": "produtos", "carrinho": "carrinho", "ensaio-fotos": "ensaio", "informacoes": "informacoes" };
const ROUTE_VIEWS = Object.fromEntries(Object.entries(VIEW_ROUTES).map(([view, route]) => [route, view]));

// Título da aba por view
const VIEW_TITLES = { "inicio": "Início", "produtos": "Produtos", "carrinho": "Carrinho", "ensaio": "Ensaio de Fotos", "informacoes": "Informações" };

let currentRoute = "";   // rota já aplicada; evita refazer o trabalho quando o hash muda por causa do próprio site
let isRouting = false;   // true enquanto applyRoute() monta a tela: nesse intervalo o site não mexe no endereço

// Um endereço sem hash e #inicio representam a mesma tela.
const canonicalRoute = (route) => route || "inicio";

/**
 * Título da aba para uma rota (ex.: "Produtos — ALUZ" ou "<nome da peça> — ALUZ").
 *
 * @param {string} route
 * @returns {string}
 */
function titleForRoute(route) {
  const [head, slug] = route.split("/");
  const product = products.find((item) => item.slug === slug);
  if (product && head === "produto") return `${product.name} — ${SITE_NAME}`;
  if (product && head === "medidas") return `Medidas: ${product.name} — ${SITE_NAME}`;
  if (VIEW_TITLES[route]) return `${VIEW_TITLES[route]} — ${SITE_NAME}`;
  return `${SITE_NAME} — Streetwear da Rua`;
}

/**
 * Registra no endereço a tela que acabou de ser aberta (isso cria uma entrada no histórico do navegador)
 * e atualiza o título da aba. Não faz nada enquanto uma rota está sendo aplicada ou se o endereço já é o mesmo.
 *
 * @param {string} route - Ex.: "produtos" ou "produto/camisa-polo-equ1l1br1um-v2"
 * @returns {void}
 */
function setRoute(route) {
  if (isRouting) return;
  document.title = titleForRoute(route);
  if (canonicalRoute(route) === canonicalRoute(currentRoute)) return;
  currentRoute = route;
  location.hash = route;
}

/**
 * Monta a tela que corresponde a uma rota (usado ao carregar a página e quando o hash muda
 * pelo botão voltar/avançar ou por um link colado). Rotas desconhecidas caem na tela mais próxima.
 *
 * @param {string} route - Conteúdo do hash, sem o "#"
 * @returns {void}
 */
function applyRoute(route) {
  const [head, slug] = route.split("/");
  const product = slug ? products.find((item) => item.slug === slug) : null;
  let resolved;

  isRouting = true;
  try {
    if (product && (head === "produto" || head === "medidas")) {
      showView("pronto-entrega");
      openProductDetail(product);
      if (head === "medidas" && hasMeasures(product)) openMeasures(product);
      resolved = head === "medidas" && hasMeasures(product) ? route : `produto/${product.slug}`;
    } else if (ROUTE_VIEWS[route]) {
      showView(ROUTE_VIEWS[route]);
      resolved = route;
    } else if (head === "produto" || head === "medidas") {
      showView("pronto-entrega"); // peça inexistente: mostra o catálogo
      resolved = "produtos";
    } else {
      showView("inicio");
      resolved = "inicio";
    }
  } finally {
    isRouting = false;
  }

  // Endereço inválido: troca pelo mais próximo sem criar outra entrada no histórico
  if (resolved !== route) history.replaceState(null, "", `#${resolved}`);
  currentRoute = resolved;
  document.title = titleForRoute(resolved);
}

/** Lê o hash atual (sem o "#"), tolerando endereços malformados. */
function readRouteFromUrl() {
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch (error) {
    return "";
  }
}

// ================================= STEP 5: Link do WhatsApp =================================

/**
 * Monta o link que abre a conversa da loja no WhatsApp com o pedido já escrito.
 * Formato `wa.me/<numero>?text=<mensagem>`; a mensagem é codificada com encodeURIComponent
 * para preservar acentos, aspas, quebras de linha e espaços na URL.
 *
 * @param {string} message - Texto do pedido (montado em checkout())
 * @returns {string} URL completa que abre a conversa no WhatsApp
 */
const getOrderLink = (message) => `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;

/**
 * Link direto da peça, para ir na mensagem do pedido (ex.: https://seusite.com.br/#produto/boné-jeans).
 * Só existe quando o site está publicado (http/https): aberto como arquivo local, o link não serviria para ninguém.
 *
 * @param {Product} product
 * @returns {string} Link da peça ou string vazia
 */
function getProductLink(product) {
  if (!/^https?:$/.test(location.protocol)) return "";
  return `${location.href.split("#")[0]}#produto/${product.slug}`;
}

// ================================= STEP 5.1: Auxiliares de venda e medidas =================================

/**
 * Texto do preço exibido no rodapé do card/detalhe.
 * Peça vendida sempre mostra "VENDIDO", independentemente do campo `price`.
 *
 * @param {Product} product
 * @returns {string}
 */
const getPriceLabel = (product) => (product.soldOut ? "VENDIDO" : product.price || "");

/**
 * Botões de compra de um produto: "COLOCAR NO CARRINHO" e "COMPRAR JÁ".
 * Os cliques são tratados por um único listener no document (STEP 8.2), via `data-cart-action`;
 * `data-product-index` é a posição do produto em `products`.
 * Vendido -> botão desativado (sem ação), para ninguém iniciar uma compra impossível.
 *
 * @param {Product} product
 * @returns {string} HTML dos botões
 */
function getBuyButtonHTML(product) {
  if (product.soldOut) {
    return '<span class="whatsapp-button is-sold-out" aria-disabled="true">PEÇA VENDIDA</span>';
  }
  const index = products.indexOf(product);
  return `<div class="buy-actions">
    <button class="cart-button" type="button" data-cart-action="add" data-product-index="${index}">COLOCAR NO CARRINHO</button>
    <button class="buy-now-button" type="button" data-cart-action="buy" data-product-index="${index}">COMPRAR JÁ</button>
  </div>`;
}

// Categorias de roupa que sempre têm os tamanhos padrão, mesmo sem tabela de medidas ou estoque cadastrado.
const SIZED_CATEGORIES = ["camiseta", "camisa", "polo", "moletom", "jaqueta", "casaco"];
const DEFAULT_SIZES = ["P", "M", "G", "GG"];

/**
 * Tamanhos disponíveis de um produto: as chaves de `measures` ou de `stock`; sem elas, P, M, G e GG nas categorias acima.
 *
 * @param {Product} product
 * @returns {string[]} Lista vazia quando a peça não tem tamanhos (ex.: boné regulável)
 */
function getSizes(product) {
  if (product.measures) return Object.keys(product.measures);
  if (product.stock && typeof product.stock === "object") return Object.keys(product.stock);
  if (SIZED_CATEGORIES.includes(normalizeText(product.category))) return DEFAULT_SIZES;
  return [];
}

/**
 * Seletor de tamanho exibido no detalhe e na tela de medidas (vazio se a peça não tem tamanhos ou está vendida).
 * Os cliques nos botões `.size-chip` são tratados no listener do STEP 8.2.
 *
 * @param {Product} product
 * @returns {string} HTML do seletor ou string vazia
 */
function getSizePickerHTML(product) {
  const sizes = getSizes(product);
  if (sizes.length === 0 || product.soldOut) return "";
  return `<div class="size-picker" role="group" aria-label="Escolha o tamanho">
      <span class="size-picker-label">Tamanho</span>
      ${sizes.map((size) => {
        const out = getStock(product, size) < 1; // sem unidade em estoque: o botão fica riscado e não pode ser escolhido
        return `<button class="size-chip${out ? " is-out" : ""}" type="button" data-size="${esc(size)}" aria-pressed="false"${out ? ` disabled aria-label="${esc(size)} — esgotado" title="Esgotado"` : ""}>${esc(size)}</button>`;
      }).join("")}
    </div>`;
}

function getColorOptions(product) {
  return product.colors || [];
}

function getColorGallery(product, color = "") {
  const options = getColorOptions(product);
  const selected = options.find((option) => option.name === color) || options[0];
  const gallery = product.gallery || (product.image ? [product.image] : []);
  return selected ? selected.gallery : gallery;
}

function getColorPickerHTML(product, selectedColor = "") {
  const options = getColorOptions(product);
  if (options.length === 0 || product.soldOut) return "";
  return `<div class="color-picker" role="group" aria-label="Escolha a cor">
     <span class="size-picker-label">Cor</span>
     ${options.map((option) => `
       <button class="color-chip${option.name === selectedColor ? " active" : ""}" type="button" data-color="${esc(option.name)}" aria-pressed="${option.name === selectedColor}">${esc(option.name)}</button>
     `).join("")}
    </div>`;
}

function getGalleryThumbnailButtonsHTML(product, gallery) {
  return gallery.map((photo, index) => `
    <button class="detail-thumbnail${index === 0 ? " active" : ""}" type="button" data-photo-index="${index}" aria-label="Ver foto ${index + 1} de ${esc(product.name)}" aria-pressed="${index === 0}">
     <img src="${esc(photo)}" alt="" loading="lazy" decoding="async">
    </button>
  `).join("");
}

/**
 * Selo "VENDIDO" que fica sobre a foto (vazio quando a peça está disponível).
 *
 * @param {Product} product
 * @returns {string} HTML do selo ou string vazia
 */
const getSoldBadgeHTML = (product) => (product.soldOut ? '<span class="sold-badge">VENDIDO</span>' : "");

/**
 * Indica se o produto tem algo para mostrar na tela de medidas (tabela e/ou imagem de referência).
 *
 * @param {Product} product
 * @returns {boolean}
 */
const hasMeasures = (product) => Boolean(product.measures);

// ================================= STEP 6: Detalhe do produto =================================

/**
 * Abre a página de detalhe de um produto (galeria de fotos, informações e botões de ação).
 *
 * Substitui a lista pela tela de detalhe: foto principal, miniaturas clicáveis (quando há
 * mais de uma foto), categoria/cor, nome, descrição, botão "MEDIDAS/RECOMENDAÇÃO" (somente se o produto
 * tem `measures`), seletor de tamanho, botões "Colocar no carrinho" / "Comprar já" e rodapé com cor e preço.
 * Quando o produto não tem nenhuma foto, mostra um desenho placeholder da peça com o texto "ALUZ".
 *
 * @param {Product} product - Produto a ser exibido
 * @returns {void}
 *
 * Side Effects:
 *  - Reescreve o `innerHTML` de `productDetail`
 *  - Esconde a grade de produtos e o cabeçalho do catálogo
 *  - Registra listeners de clique (voltar, ver medidas, miniaturas)
 */
function openProductDetail(product, selectedColor = "") {
  // Sai do modo de medidas (caso venha de openMeasures) e esconde o cabeçalho padrão do catálogo
  catalogView.classList.remove("measure-view");
  catalogView.querySelector(".measure-heading")?.remove();
  catalogView.querySelector(".catalog-heading").hidden = true;

  // Lista de fotos do detalhe: usa a galeria, ou apenas a imagem principal, ou nada
  let gallery = getColorGallery(product, selectedColor);

  // Foto principal = primeira da galeria; sem fotos, usa o desenho placeholder da categoria
  const image = gallery.length
    ? `<img src="${esc(gallery[0])}" alt="${esc(product.name)}" data-slug="${esc(product.slug)}">`
    : garmentHTML(product);
  const setMainImage = (photo) => {
    let mainImage = productDetail.querySelector(".detail-image img");
    if (!mainImage) {
      const frame = productDetail.querySelector(".detail-image");
      frame.querySelector(".garment")?.remove();
      frame.insertAdjacentHTML("afterbegin", `<img alt="${esc(product.name)}" data-slug="${esc(product.slug)}">`);
      mainImage = frame.querySelector("img");
    }
    mainImage.src = photo;
  };

  // Monta todo o HTML do detalhe de uma vez e injeta no container
  productDetail.innerHTML = `
    <div class="detail-gallery">
      <div class="detail-image${product.soldOut ? " is-sold-out" : ""}">${image}${getSoldBadgeHTML(product)}</div>
      ${gallery.length > 1 ? `
        <div class="detail-thumbnails" role="group" aria-label="Fotos de ${esc(product.name)}">
          ${getGalleryThumbnailButtonsHTML(product, gallery)}
        </div>
      ` : ""}
    </div>
    <div class="detail-info">
      <button class="detail-back" type="button">‹ Todas as peças</button>
      <div class="detail-copy">
        <p class="detail-category">${esc(product.category)} / ${esc(product.color)}</p>
        <h1 tabindex="-1">${esc(product.name)}</h1>
        <p class="product-description">${esc(product.detailDescription || product.description)}</p>
      </div>
      ${hasMeasures(product) ? '<button class="measure-button detail-measure-button" type="button">MEDIDAS/RECOMENDAÇÃO</button>' : ""}
      ${getColorPickerHTML(product, selectedColor)}
      ${getSizePickerHTML(product)}
      ${getBuyButtonHTML(product)}
      <div class="detail-meta">
        <span>${esc(product.color)}</span>
        <span>${esc(getPriceLabel(product))}</span>
      </div>
    </div>
  `;

  // Mostra o painel de detalhe e esconde a lista de produtos
  productDetail.hidden = false;
  productDetail.classList.add("visible");
  productGrid.hidden = true;

  // Os botões acima foram criados agora (via innerHTML), então os listeners são ligados aqui
  productDetail.querySelector(".detail-back").addEventListener("click", () => {
    closeProductDetail();
    // Devolve o foco ao botão "VER PRODUTO" da peça que estava aberta (teclado e leitores de tela)
    productGrid.querySelector(`[data-slug="${product.slug}"] .product-open-button`)?.focus();
  });
  productDetail.querySelector(".detail-measure-button")?.addEventListener("click", () => {
    openMeasures(product, productDetail.querySelector(".color-chip.active")?.dataset.color || "");
  });
  productDetail.querySelector(".detail-gallery").addEventListener("click", (event) => {
    const thumbnail = event.target.closest(".detail-thumbnail");
    if (!thumbnail) return;
    const photo = gallery[Number(thumbnail.dataset.photoIndex)];
    if (!photo) return;
    setMainImage(photo);
    productDetail.querySelectorAll(".detail-thumbnail").forEach((button) => {
      const isActive = button === thumbnail;
      button.classList.toggle("active", isActive);
      button.setAttribute("aria-pressed", String(isActive));
    });
  });

  productDetail.querySelector(".color-picker")?.addEventListener("click", (event) => {
    const colorChip = event.target.closest(".color-chip");
    if (!colorChip) return;
    const picker = colorChip.closest(".color-picker");
    picker.querySelectorAll(".color-chip").forEach((button) => {
      const isActive = button === colorChip;
      button.classList.toggle("active", isActive);
      button.setAttribute("aria-pressed", String(isActive));
    });
    gallery = getColorGallery(product, colorChip.dataset.color);
    if (gallery.length) setMainImage(gallery[0]);

    const thumbnails = productDetail.querySelector(".detail-thumbnails");
    if (gallery.length > 1) {
      const buttons = getGalleryThumbnailButtonsHTML(product, gallery);
      if (thumbnails) {
        thumbnails.innerHTML = buttons;
      } else {
        productDetail.querySelector(".detail-image").insertAdjacentHTML(
          "afterend",
          `<div class="detail-thumbnails" role="group" aria-label="Fotos de ${esc(product.name)}">${buttons}</div>`
        );
      }
    } else {
      thumbnails?.remove();
    }
  });

  // Acessibilidade: leva o foco ao título da peça, para o leitor de tela anunciar a tela nova
  productDetail.querySelector("h1")?.focus({ preventScroll: true });
  catalogView.scrollTop = 0;

  trackEvent("ver_produto", { produto: product.name });
  setRoute(`produto/${product.slug}`);
}

// ================================= STEP 7: Tela de medidas =================================

/**
 * Abre a tela de medidas de um produto (imagem de referência e tabela de tamanhos).
 *
 * Só funciona para produtos com `measures`. Troca o cabeçalho do catálogo por um título
 * acessível e exibe o botão de voltar, a tabela de medidas e a imagem de referência.
 *
 * @param {Product} product - Produto cujas medidas serão exibidas
 * @returns {void}
 *
 * Side Effects:
 *  - Adiciona a classe `measure-view` ao catálogo e insere um `.measure-heading` no DOM
 *  - Reescreve o `innerHTML` de `productDetail`
 */
function openMeasures(product, selectedColor = "") {
  if (!hasMeasures(product)) return; // Produto sem medidas cadastradas: nada a mostrar

  // Ativa o modo de medidas e substitui qualquer título de medidas anterior por um novo
  catalogView.classList.add("measure-view");
  catalogView.querySelector(".measure-heading")?.remove();
  const measureHeading = document.createElement("div");
  measureHeading.className = "measure-heading";
  measureHeading.classList.add("visually-hidden");
  measureHeading.innerHTML = `<h1 tabindex="-1">Medidas: ${esc(product.name)}</h1>`;
  catalogView.insertBefore(measureHeading, productDetail); // O título entra logo acima do painel de detalhe

  const rows = Object.entries(product.measures);
  const columns = Object.keys(rows[0][1]);
  productDetail.innerHTML = `
    <div>
      <button class="measure-button measure-back" type="button">‹ Voltar ao produto</button>
      <table class="measure-table">
        <caption>Medidas de ${esc(product.name)} (cm)</caption>
        <thead><tr><th scope="col">Tamanho</th>${columns.map((column) => `<th scope="col">${esc(column)}</th>`).join("")}</tr></thead>
        <tbody>${rows.map(([size, values]) => `<tr><th scope="row">${esc(size)}</th>${columns.map((column) => `<td>${esc(values[column])}</td>`).join("")}</tr>`).join("")}</tbody>
      </table>
      <img class="measure-poster" src="tela medidas.png" alt="Recomendações de conservação e tabela de medidas">
    </div>
  `;
  productDetail.querySelector(".measure-back").addEventListener("click", () => openProductDetail(product, selectedColor));

  // Exibe o painel e esconde a lista de produtos
  productDetail.hidden = false;
  productDetail.classList.add("visible");
  productGrid.hidden = true;

  // Acessibilidade: foco no título da tela de medidas
  measureHeading.querySelector("h1").focus();

  setRoute(`medidas/${product.slug}`);
}

// ================================= STEP 8: Lista de produtos e busca =================================

/**
 * Normaliza um texto para comparação na busca: minúsculas, sem acentos e sem espaços nas pontas.
 *
 * Assim "acessorio" encontra "acessório" e "CAMISA" encontra "camisa".
 *
 * @param {string} text - Texto original (nome do produto, termo digitado etc.)
 * @returns {string} Texto normalizado
 */
const normalizeText = (text) =>
  String(text ?? "")
    .normalize("NFD")                 // separa letra + acento (ex.: "é" -> "e" + "´")
    .replace(/[\u0300-\u036f]/g, "") // remove os acentos
    .toLowerCase()
    .trim();

/**
 * Desenha a lista de produtos no catálogo, respeitando o texto digitado na busca.
 *
 * Filtra `products` comparando o termo (sem diferenciar maiúsculas/minúsculas) com
 * nome + categoria + cor de cada peça. Atualiza o contador de peças, gera um card por produto
 * (foto, categoria/cor, nome, descrição, botões "VER PRODUTO", "COLOCAR NO CARRINHO" e "COMPRAR JÁ", rodapé)
 * e, por fim, liga os cliques que abrem o detalhe. Se nada for encontrado, mostra uma mensagem.
 *
 * @returns {void}
 *
 * Side Effects:
 *  - Atualiza o texto de `productCount`
 *  - Reescreve o `innerHTML` de `productGrid`
 *  - Registra listeners de clique nos botões e nas fotos dos cards
 */
function renderProducts() {
  // Termo de busca normalizado: sem espaços nas pontas e em minúsculas
  const term = normalizeText(searchInput.value);

  // Mantém apenas os produtos que combinam com a busca (busca vazia = todos)
  const visibleProducts = products.filter((product) => {
    const matchesSearch = term === "" ||
      normalizeText(`${product.name} ${product.category} ${product.color}`).includes(term);
    return matchesSearch;
  });

  productCount.textContent = visibleProducts.length;

  // Gera o HTML de todos os cards de uma vez
  productGrid.innerHTML = visibleProducts.map((product) => {
    // Foto da listagem; sem foto, usa o desenho placeholder da categoria
    const image = product.image
      ? `<img src="${esc(product.image)}" alt="${esc(product.name)}" data-slug="${esc(product.slug)}" loading="lazy" decoding="async">`
      : garmentHTML(product);

    return `
      <article class="product-listing${product.soldOut ? " is-sold-out" : ""}" data-slug="${esc(product.slug)}">
        <div class="listing-image">${image}${getSoldBadgeHTML(product)}</div>
        <div class="listing-info">
          <p class="detail-category">${esc(product.category)} / ${esc(product.color)}</p>
          <h2>${esc(product.name)}</h2>
          <p class="product-description">${esc(product.description)}</p>
          <div class="listing-actions">
            <button class="product-open-button" type="button">VER PRODUTO</button>
            ${getBuyButtonHTML(product)}
          </div>
          <div class="detail-meta">
            <span>${esc(product.color)}</span>
            <span>${esc(getPriceLabel(product))}</span>
          </div>
        </div>
      </article>
    `;
  }).join("");

  // Estado vazio: nenhum produto passou pelo filtro
  if (visibleProducts.length === 0) {
    productGrid.innerHTML = '<p class="empty-state">Nenhuma peça encontrada.</p>';
  }

  // Liga os cliques dos cards recém-criados. O índice do card é o mesmo de `visibleProducts`,
  // então é possível recuperar o produto correspondente a cada card.
  productGrid.querySelectorAll(".product-listing").forEach((card, index) => {
    const product = visibleProducts[index];
    const openButton = card.querySelector(".product-open-button");
    const listingImage = card.querySelector(".listing-image");

    openButton?.addEventListener("click", () => openProductDetail(product));

    // A foto também é clicável e abre o mesmo detalhe do botão "VER PRODUTO"
    listingImage.style.cursor = "pointer";
    listingImage.addEventListener("click", () => openProductDetail(product));
  });
}

// ================================= STEP 8.1: Informações da loja e contato =================================

/** Nome de cada linha da tabela SHIPPING, como aparece na view "Informações" (a ordem é a ordem de exibição). */
const SHIPPING_LABELS = {
  mesmoEstado: () => `${UF_NAMES[SHIPPING.originUF] || SHIPPING.originUF} (mesmo estado)`,
  sul        : () => "Demais estados do Sul",
  sudeste    : () => "Sudeste",
  centroOeste: () => "Centro-Oeste",
  nordeste   : () => "Nordeste",
  norte      : () => "Norte"
};

/**
 * Lista de frete e prazo por região, montada a partir de SHIPPING (a mesma tabela que o carrinho usa).
 * Assim o que o cliente lê em "Informações" nunca difere do que ele paga no carrinho.
 *
 * @returns {string} HTML da lista (vazio se SHIPPING não tiver nenhuma região)
 */
function shippingListHTML() {
  const rows = Object.keys(SHIPPING_LABELS)
    .filter((key) => SHIPPING.rates[key])
    .map((key) => `<li><span>${esc(SHIPPING_LABELS[key]())}</span><strong>${formatBRL(SHIPPING.rates[key].price)} · ${esc(SHIPPING.rates[key].days)}</strong></li>`);
  if (rows.length === 0) return "";
  const free = SHIPPING.freeAbove > 0 ? `<p class="info-note">Frete grátis em compras a partir de ${formatBRL(SHIPPING.freeAbove)}.</p>` : "";
  return `<ul class="ship-list">${rows.join("")}</ul>${free}<p class="info-note">O valor exato aparece no carrinho, depois que você informa o CEP.</p>`;
}

/**
 * Monta os contatos da barra lateral e os blocos da view "Informações" a partir de SITE_INFO e SHIPPING.
 *
 * - Barra lateral: botão de WhatsApp (sempre), de Instagram e de E-mail (se preenchidos em SITE_INFO).
 * - View "Informações": "Como comprar" e "Envio e prazo" (sempre) e, só se preenchidos, "Pagamento",
 *   "Trocas e devoluções" e "Perguntas frequentes"; no fim, os mesmos botões de contato.
 *
 * Roda uma vez, na carga da página.
 *
 * @returns {void}
 *
 * Side Effects:
 *  - Reescreve o `innerHTML` de `sidebarContact` e de `infoContent`
 */
function renderStoreInfo() {
  const linkAttrs = 'target="_blank" rel="noopener noreferrer"';
  const instagram = SITE_INFO.instagram.trim().replace(/^@/, "");
  const email = SITE_INFO.email.trim();

  // Botões de contato (reaproveitados na barra lateral e no fim da view "Informações")
  const contactLinks = [
    `<a href="https://wa.me/${WHATSAPP_NUMBER}" ${linkAttrs}>WhatsApp</a>`,
    instagram ? `<a href="https://instagram.com/${encodeURIComponent(instagram)}" ${linkAttrs}>Instagram</a>` : "",
    email ? `<a href="mailto:${esc(email)}">E-mail</a>` : ""
  ].join("");

  sidebarContact.innerHTML = `
    <p class="sidebar-contact-title">Fale com a gente</p>
    <div class="sidebar-contact-links">${contactLinks}</div>
  `;

  // Cada bloco é [título, HTML do conteúdo, classe extra].
  const blocks = [
    ["ALUZ", "<p>ALUZ transforma códigos da rua em peças autorais. Criada para quem vive fora do padrão e encontra identidade no underground.</p>", "info-block-wide"],
    ["Como comprar", `
      <ol>
        <li>Escolha a peça no catálogo.</li>
        <li>Toque em “Colocar no carrinho” (ou em “Comprar já” para ir direto ao pedido).</li>
        <li>No carrinho, confira tamanhos e quantidades e calcule o frete com o seu CEP.</li>
        <li>No carrinho, toque em “Finalizar pedido” e informe seus dados para pagar pelo checkout seguro do Mercado Pago.</li>
        <li>Se preferir, você também pode enviar o pedido pelo WhatsApp e combinar o pagamento com a loja.</li>
      </ol>`, "info-how"]
  ];
  if (SITE_INFO.payment.length) {
    blocks.push(["Pagamento", `<ul>${SITE_INFO.payment.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`, "info-payment"]);
  }
  const shippingText = SITE_INFO.shipping.trim();
  const shippingList = shippingListHTML();
  if (shippingText || shippingList) {
    blocks.push(["Envio e prazo", `${shippingText ? `<p>${esc(shippingText)}</p>` : ""}${shippingList}`, "info-shipping"]);
  }
  const privacyText = SITE_INFO.privacy.trim();
  if (privacyText) {
    blocks.push(["Aviso de privacidade", '<button class="info-policy-button" type="button" data-policy-open="privacy">Ler aviso</button>', "info-privacy"]);
  }
  const returnsText = SITE_INFO.returns.trim();
  if (returnsText) {
    blocks.push(["Trocas e devoluções", '<button class="info-policy-button" type="button" data-policy-open="returns">Ler termos</button>', "info-returns"]);
  }
  if (SITE_INFO.faq.length) {
    // <details> abre e fecha sem JavaScript e já funciona com teclado e leitor de tela
    blocks.push(["Perguntas frequentes", SITE_INFO.faq.map((item) => `
      <details class="faq-item">
        <summary>${esc(item.q)}</summary>
        <p>${esc(item.a)}</p>
      </details>`).join(""), "info-block-wide"]);
  }
  if (SITE_INFO.dropsList) {
    const dropsText = "Olá! Quero receber aviso dos próximos drops da ALUZ.";
    blocks.push(["Avisos de drops", `
      <p>Quer saber primeiro quando sair peça nova? Entre na lista de avisos pelo WhatsApp.</p>
      <div class="info-links"><a href="https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(dropsText)}" ${linkAttrs} data-track="avise_drops">Quero ser avisado</a></div>`]);
  }
  blocks.push(["Contato", `<div class="info-links">${contactLinks}</div>`, "info-contact"]);

  const policies = [
    ...(privacyText ? [{ id: "privacy", title: "Aviso de privacidade", text: privacyText }] : []),
    ...(returnsText ? [{ id: "returns", title: "Trocas e devoluções", text: returnsText }] : [])
  ];
  const policyDialogs = policies.map((policy) => `
    <dialog class="policy-dialog" data-policy-dialog="${policy.id}" aria-labelledby="policy-${policy.id}-title">
      <div class="policy-dialog-inner">
        <button class="policy-dialog-close" type="button" data-policy-close aria-label="Fechar">×</button>
        <h2 id="policy-${policy.id}-title">${esc(policy.title)}</h2>
        <p>${esc(policy.text)}</p>
        ${policy.id === "returns" ? `<div class="info-links"><a href="https://wa.me/${WHATSAPP_NUMBER}" ${linkAttrs}>Falar no WhatsApp (47) 98928-8039</a></div>` : ""}
      </div>
    </dialog>`).join("");

  infoContent.innerHTML = blocks
    .map(([title, body, extra = ""]) => `<section class="info-block ${extra}"><h2>${title}</h2>${body}</section>`)
    .join("") + policyDialogs;

  infoContent.addEventListener("click", (event) => {
    const trigger = event.target.closest("[data-policy-open]");
    if (trigger) {
      infoContent.querySelector(`[data-policy-dialog="${trigger.dataset.policyOpen}"]`).showModal();
      return;
    }

    const closeButton = event.target.closest("[data-policy-close]");
    if (closeButton) closeButton.closest("dialog").close();
  });

  infoContent.querySelectorAll(".policy-dialog").forEach((dialog) => {
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
  });
}

renderStoreInfo();

// Métricas dos botões de contato (WhatsApp, Instagram, E-mail e lista de drops); os botões são recriados, por isso um listener só no document
document.addEventListener("click", (event) => {
  const link = event.target.closest("#sidebar-contact a, #info-content .info-links a");
  if (!link) return;
  trackEvent(link.dataset.track || "clique_contato", { canal: link.dataset.track ? "WhatsApp (lista de drops)" : link.textContent.trim() });
});

// ================================= STEP 8.2: Carrinho de compras =================================
// O carrinho guarda só { name, size, qty } e fica salvo no localStorage (sobrevive ao fechar a aba).
// Preço, foto e tamanhos válidos são sempre lidos de `products`, então mudar o catálogo atualiza o carrinho.
// A compra termina no WhatsApp: "Finalizar pedido" abre a conversa da loja com a lista dos itens e o total.

const CART_KEY = "aluzCart";  // chave do localStorage
const MAX_QTY = 10;           // limite de unidades por item
let cartCep = "";             // CEP digitado no resumo, já com máscara (mantido ao redesenhar o carrinho)
let cartShipping = null;      // resultado do cálculo: { cep, street, neighborhood, city, uf, price, days } ou null
let cartShippingLoading = false; // true enquanto consulta o CEP
let cartShippingMsg = "";     // mensagem de erro do cálculo de frete
// Dados digitados na tela de finalização (só em memória, nunca salvos). `cep` guarda de qual CEP vieram rua/bairro sugeridos.
let checkoutData = { name: "", surname: "", cpf: "", email: "", phone: "", street: "", number: "", complement: "", neighborhood: "", cep: "" };
let toastTimer;               // timer do aviso "no carrinho"

/** Acha o produto pelo nome (o nome é o identificador usado no carrinho). */
const findProduct = (name) => products.find((product) => product.name === name);

/**
 * Converte um texto de preço em número: "R$ 220,00" -> 220. Retorna null quando não há valor ("a informar").
 *
 * @param {string|undefined} text
 * @returns {number|null}
 */
function parsePrice(text) {
  const match = String(text ?? "").match(/\d[\d.]*(?:,\d{1,2})?/);
  if (!match) return null;
  const value = Number(match[0].replace(/\./g, "").replace(",", "."));
  return Number.isFinite(value) ? value : null;
}

/**
 * Lê o carrinho salvo, descartando itens inválidos (peça que não existe mais, vendida ou com tamanho antigo).
 *
 * @returns {{name: string, size: string, color: string, qty: number}[]}
 */
function loadCart() {
  try {
    const saved = JSON.parse(localStorage.getItem(CART_KEY) || "[]");
    if (!Array.isArray(saved)) return [];
    return saved
      .map((item) => ({
        name: String(item.name),
        size: String(item.size || ""),
        color: String(item.color || ""),
        qty : Math.min(MAX_QTY, Math.max(1, parseInt(item.qty, 10) || 1))
      }))
      .filter((item) => {
        const product = findProduct(item.name);
        const colors = getColorOptions(product || {});
        // Some do carrinho a peça que acabou, mudou de nome ou ficou sem estoque naquele tamanho
        return product && !product.soldOut &&
          (!item.size || getSizes(product).includes(item.size)) &&
          (!colors.length || !item.color || colors.some((option) => option.name === item.color)) &&
          getStock(product, item.size) >= 1;
      })
      .map((item) => ({ ...item, qty: Math.min(item.qty, getMaxQty(findProduct(item.name), item.size)) })); // nunca mais que o estoque
  } catch (e) {
    return []; // storage bloqueado ou JSON quebrado: começa vazio
  }
}

let cart = loadCart();

/**
 * Salva o carrinho, atualiza o contador do menu e, se a view do carrinho está aberta, redesenha.
 *
 * @returns {void}
 */
function saveCart() {
  try { localStorage.setItem(CART_KEY, JSON.stringify(cart)); } catch (e) {}
  const units = cart.reduce((sum, item) => sum + item.qty, 0);
  cartBadge.textContent = units;
  cartBadge.hidden = units === 0;
  cartToggleBadge.textContent = units;
  cartToggleBadge.hidden = units === 0;
  cartToggle.setAttribute("aria-label", units ? `Abrir carrinho, ${units} ${units === 1 ? "item" : "itens"}` : "Abrir carrinho");
  if (!cartView.hidden) {
    renderCart();
    document.querySelector("#cart-status").textContent = units
      ? `Carrinho atualizado: ${units} ${units === 1 ? "item" : "itens"}, total ${getCartTotals().totalText}.`
      : "Carrinho vazio.";
  }
}

/**
 * Coloca uma unidade da peça no carrinho (soma na linha existente se produto, tamanho e cor forem iguais).
 *
 * @param {Product} product
 * @param {string} [size] - Tamanho escolhido ("" quando a peça não tem tamanho ou ainda não foi escolhido)
 * @param {string} [color] - Cor escolhida ("" quando o produto não oferece variações de cor)
 * @returns {void}
 */
function addToCart(product, size = "", color = "") {
  const max = getMaxQty(product, size);
  const line = cart.find((item) => item.name === product.name && item.size === size && item.color === color);
  if (line) {
    if (line.qty >= max) return false; // já tem todas as unidades disponíveis
    line.qty += 1;
  } else {
    if (max < 1) return false;
    cart.push({ name: product.name, size, color, qty: 1 });
  }
  saveCart();
  return true;
}

/**
 * Valor do frete para o subtotal atual: null (ainda não calculado), 0 (grátis) ou o preço da região.
 *
 * @param {number} subtotal
 * @returns {number|null}
 */
function getShippingCost(subtotal) {
  if (!cartShipping) return null;
  if (SHIPPING.freeAbove > 0 && subtotal >= SHIPPING.freeAbove) return 0;
  return cartShipping.price;
}

/**
 * Calcula unidades, subtotal, frete e o texto do total. Peças com preço "a informar" não entram na soma
 * e fazem o total indicar "+ itens a combinar".
 *
 * @returns {{units: number, subtotalText: string, shippingText: string, totalText: string}}
 */
function getCartTotals() {
  let units = 0, subtotal = 0, unpriced = 0;
  cart.forEach((line) => {
    const unit = parsePrice(findProduct(line.name).price);
    units += line.qty;
    if (unit === null) unpriced += line.qty;
    else subtotal += unit * line.qty;
  });

  const shipping = getShippingCost(subtotal);
  const sum = subtotal + (shipping || 0);

  let subtotalText = formatBRL(subtotal);
  if (unpriced) subtotalText = subtotal > 0 ? `${subtotalText} + a combinar` : "a combinar";

  let totalText = formatBRL(sum);
  if (unpriced) totalText = sum > 0 ? `${totalText} + itens a combinar` : "a combinar";

  const shippingText = shipping === null ? "calcule abaixo" : shipping === 0 ? "Grátis" : formatBRL(shipping);
  return { units, subtotalText, shippingText, totalText };
}

/** Aplica a máscara de CEP: "89270000" -> "89270-000". */
const maskCep = (value) => {
  const digits = String(value).replace(/\D/g, "").slice(0, 8);
  return digits.length > 5 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : digits;
};

/**
 * Consulta o CEP no ViaCEP e calcula o frete pela tabela SHIPPING. Atualiza `cartShipping` / `cartShippingMsg`.
 *
 * @returns {Promise<void>}
 */
async function calculateShipping() {
  const digits = cartCep.replace(/\D/g, "");
  cartShipping = null;
  cartShippingMsg = "";

  if (digits.length !== 8) {
    cartShippingMsg = "Digite um CEP com 8 números.";
    refreshCartSummary();
    return;
  }

  cartShippingLoading = true;
  refreshCartSummary();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`https://viacep.com.br/ws/${digits}/json/`, { signal: controller.signal });
    const data = await response.json();
    if (!response.ok || data.erro) {
      cartShippingMsg = "CEP não encontrado. Confira os números.";
    } else {
      const rate = data.uf === SHIPPING.originUF ? SHIPPING.rates.mesmoEstado : SHIPPING.rates[UF_REGION[data.uf]];
      if (!rate) {
        cartShippingMsg = "Não conseguimos calcular o frete para esse CEP. Chame a gente no WhatsApp.";
      } else if (cartCep.replace(/\D/g, "") === digits) { // ignora a resposta se o cliente já trocou o CEP
        cartShipping = {
          cep: digits,
          street: data.logradouro || "",
          neighborhood: data.bairro || "",
          city: data.localidade || "",
          uf: data.uf,
          price: rate.price,
          days: rate.days
        };
      }
    }
  } catch (e) {
    cartShippingMsg = "Não foi possível consultar o CEP agora. Tente de novo em instantes.";
  } finally {
    clearTimeout(timeout);
    cartShippingLoading = false;
  }
  refreshCartSummary();
}

/** Texto abaixo do campo de CEP: erro, cidade/prazo do frete calculado ou o link para descobrir o CEP. */
function shippingResultHTML() {
  if (cartShippingMsg) return `<span class="cart-shipping-error">${escapeHTML(cartShippingMsg)}</span>`;
  if (cartShipping) {
    return `${escapeHTML(cartShipping.city)} / ${escapeHTML(cartShipping.uf)} — entrega em ${escapeHTML(cartShipping.days)}`;
  }
  return `<a href="https://buscacepinter.correios.com.br/app/endereco/index.php" target="_blank" rel="noopener">Não sei meu CEP</a>`;
}

/**
 * Atualiza só os pontos do resumo que mudam com o frete (valor, total, mensagem e botão),
 * sem redesenhar o carrinho — assim o campo de CEP não perde o foco enquanto o cliente digita.
 *
 * @returns {void}
 */
function refreshCartSummary() {
  const summary = cartContent.querySelector(".cart-summary");
  if (!summary) return;
  const totals = getCartTotals();
  summary.querySelector("[data-sum-subtotal]").textContent = totals.subtotalText;
  summary.querySelector("[data-sum-shipping]").textContent = totals.shippingText;
  const total = summary.querySelector("[data-sum-total]");
  if (total.textContent !== totals.totalText) total.textContent = totals.totalText; // só anuncia quando muda
  summary.querySelector(".cart-shipping-result").innerHTML = shippingResultHTML();
  const button = summary.querySelector(".cart-shipping-button");
  button.disabled = cartShippingLoading;
  button.textContent = cartShippingLoading ? "..." : "CALCULAR";
}

/** Aviso temporário "adicionado ao carrinho", com atalho para abrir o carrinho (útil no celular, onde o menu fica fechado). */
function showCartToast(message) {
  let toast = document.querySelector(".cart-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.className = "cart-toast";
    toast.setAttribute("role", "status");
    document.body.appendChild(toast);
  }
  toast.innerHTML = `<span>${escapeHTML(message)}</span><button type="button" data-cart-action="open">VER CARRINHO</button>`;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 3800);
}

/**
 * Desenha a view do carrinho: lista de itens (foto, tamanho, quantidade, preço) e o resumo do pedido.
 *
 * @returns {void}
 */
function renderCart() {
  const paymentReturnNotice = new URLSearchParams(location.search).get("checkout_return") === "1"
    ? `<p class="cart-note" role="status">Você voltou do checkout. Confira o status na sua conta Mercado Pago; o retorno ao site, por si só, não confirma o pagamento.</p>`
    : "";
  if (cart.length === 0) {
    cartContent.innerHTML = `
      <div class="cart-empty">
        ${paymentReturnNotice}
        <p>Seu carrinho está vazio.</p>
        <button class="buy-now-button" type="button" data-cart-shop>VER PRODUTOS</button>
      </div>`;
    return;
  }

  const rows = cart.map((line, index) => {
    const product = findProduct(line.name);
    const unit = parsePrice(product.price);
    const photo = line.color
      ? getColorGallery(product, line.color)[0]
      : product.image || (product.gallery && product.gallery[0]);
    const image = photo
      ? `<img src="${esc(photo)}" alt="${esc(product.name)}" data-slug="${esc(product.slug)}" loading="lazy" decoding="async">`
      : garmentHTML(product);
    const maxQty = getMaxQty(product, line.size);
    const left = getStock(product, line.size);
    const stockNote = Number.isFinite(left) && left >= 1 && left <= 3
      ? `<p class="cart-stock-note">${left === 1 ? "Última unidade" : `Últimas ${left} unidades`}</p>` : "";
    const sizes = getSizes(product);
    const sizeSelect = sizes.length ? `
        <label class="cart-size">Tamanho
          <select data-cart-size>
            <option value="">Escolher</option>
            ${sizes.map((size) => {
              const out = getStock(product, size) < 1 && size !== line.size; // esgotado (menos o que já está escolhido)
              return `<option value="${esc(size)}"${size === line.size ? " selected" : ""}${out ? " disabled" : ""}>${esc(size)}${out ? " (esgotado)" : ""}</option>`;
            }).join("")}
          </select>
        </label>` : "";
    const colors = getColorOptions(product);
    const colorSelect = colors.length ? `
        <label class="cart-color">Cor
          <select data-cart-color>
            <option value="">Escolher</option>
            ${colors.map((option) => `<option value="${esc(option.name)}"${option.name === line.color ? " selected" : ""}>${esc(option.name)}</option>`).join("")}
          </select>
        </label>` : "";

    return `
      <article class="cart-item" data-cart-index="${index}">
        <div class="cart-item-image">${image}</div>
        <div class="cart-item-info">
          <p class="detail-category">${esc(product.category)} / ${esc(product.color)}</p>
          <h2>${esc(product.name)}</h2>${sizeSelect}${colorSelect}${stockNote}
          <div class="cart-item-row">
            <div class="cart-qty" role="group" aria-label="Quantidade">
              <button type="button" data-cart-qty="-1" aria-label="Diminuir quantidade de ${esc(product.name)}">−</button>
              <span>${line.qty}</span>
              <button type="button" data-cart-qty="1" aria-label="Aumentar quantidade de ${esc(product.name)}"${line.qty >= maxQty ? " disabled" : ""}>+</button>
            </div>
            <strong class="cart-item-price">${unit === null ? "a combinar" : formatBRL(unit * line.qty)}</strong>
          </div>
          <button class="cart-remove" type="button" data-cart-remove aria-label="Remover ${esc(product.name)}">Remover</button>
        </div>
      </article>`;
  }).join("");

  const { units, subtotalText, shippingText, totalText } = getCartTotals();
  cartContent.innerHTML = `
    ${paymentReturnNotice}
    <div class="cart-layout">
      <div class="cart-items">${rows}</div>
      <aside class="cart-summary" aria-label="Resumo do pedido">
        <h2>Resumo</h2>
        <dl>
          <div><dt>Itens</dt><dd>${units}</dd></div>
          <div><dt>Subtotal</dt><dd data-sum-subtotal>${subtotalText}</dd></div>
          <div><dt>Frete</dt><dd data-sum-shipping>${shippingText}</dd></div>
          <div class="cart-total"><dt>Total</dt><dd data-sum-total aria-live="polite">${totalText}</dd></div>
        </dl>
        <form class="cart-shipping" data-cart-shipping-form novalidate>
          <label for="cart-cep">Calcular frete (CEP)</label>
          <div class="cart-shipping-row">
            <input id="cart-cep" type="text" inputmode="numeric" autocomplete="postal-code" maxlength="9" placeholder="00000-000" value="${escapeHTML(cartCep)}">
            <button class="cart-shipping-button" type="submit"${cartShippingLoading ? " disabled" : ""}>${cartShippingLoading ? "..." : "CALCULAR"}</button>
          </div>
          <p class="cart-shipping-result" aria-live="polite">${shippingResultHTML()}</p>
        </form>
        <p class="cart-error" role="alert" hidden></p>
        <button class="buy-now-button cart-checkout" type="button" data-cart-checkout>FINALIZAR PEDIDO</button>
        <p class="cart-note">Na próxima tela você informa os dados de entrega e escolhe pagar pelo Mercado Pago ou enviar o pedido pelo WhatsApp.</p>
        <div class="cart-secondary">
          <button class="cart-link" type="button" data-cart-shop>Continuar comprando</button>
          <button class="cart-link" type="button" data-cart-clear>Esvaziar carrinho</button>
        </div>
      </aside>
    </div>`;
}

/** Mostra uma mensagem de erro no resumo do carrinho. */
function showCartError(text) {
  const error = cartContent.querySelector(".cart-error");
  if (!error) return;
  error.textContent = text;
  error.hidden = false;
}

/**
 * "Finalizar pedido": exige o tamanho de toda peça que tem tamanhos e o frete calculado;
 * depois abre a tela com os dados do cliente (openCheckoutModal).
 *
 * @returns {void}
 */
function checkout() {
  const missing = cart.filter((line) => getSizes(findProduct(line.name)).length && !line.size);
  if (missing.length) {
    showCartError(`Escolha o tamanho de: ${[...new Set(missing.map((line) => line.name))].join(", ")}.`);
    return;
  }
  const missingColor = cart.filter((line) => getColorOptions(findProduct(line.name)).length && !line.color);
  if (missingColor.length) {
    showCartError(`Escolha a cor de: ${[...new Set(missingColor.map((line) => line.name))].join(", ")}.`);
    return;
  }
  if (!cartShipping || cartShipping.cep !== cartCep.replace(/\D/g, "")) {
    showCartError("Calcule o frete com o seu CEP antes de finalizar.");
    cartContent.querySelector("#cart-cep")?.focus();
    return;
  }
  openCheckoutModal();
}

// ---------------------------- Tela de finalização (dados do cliente) ----------------------------

const maskCpf = (value) => {
  const d = String(value).replace(/\D/g, "").slice(0, 11);
  return d.replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d{1,2})$/, "$1-$2");
};

const maskPhone = (value) => {
  const d = String(value).replace(/\D/g, "").slice(0, 11);
  if (d.length <= 2) return d ? `(${d}` : "";
  if (d.length <= 6) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
  if (d.length <= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
};

/** Confere os dígitos verificadores do CPF (e recusa sequências como 111.111.111-11). */
function isValidCpf(value) {
  const d = String(value).replace(/\D/g, "");
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  for (let length = 9; length <= 10; length++) {
    let sum = 0;
    for (let i = 0; i < length; i++) sum += Number(d[i]) * (length + 1 - i);
    const digit = ((sum * 10) % 11) % 10;
    if (digit !== Number(d[length])) return false;
  }
  return true;
}

let checkoutModal = null;   // criado na primeira abertura
let checkoutOpener = null;  // botão que abriu a tela (o foco volta para ele ao fechar)

/** Monta um campo com rótulo flutuante (o rótulo sobe quando o campo tem texto). */
const checkoutField = (name, label, attrs = "", extraClass = "") =>
  `<div class="ck-field ${extraClass}"><input id="ck-${name}" name="${name}" placeholder=" " ${attrs}><label for="ck-${name}">${label}</label></div>`;

/** Cria a tela de dados do cliente (uma vez) e liga seus eventos. */
function buildCheckoutModal() {
  checkoutModal = document.createElement("dialog"); // nativo: prende o foco, fecha com Esc e isola o fundo
  checkoutModal.className = "checkout-modal";
  checkoutModal.setAttribute("aria-labelledby", "checkout-title");
  checkoutModal.innerHTML = `
    <div class="checkout-backdrop" data-checkout-close></div>
    <form class="checkout-card" novalidate>
      <button class="checkout-close" type="button" aria-label="Fechar" data-checkout-close>×</button>
      <p class="eyebrow">ALUZ / FINALIZAR PEDIDO</p>
      <h2 id="checkout-title">Seus dados</h2>

      <h3 class="ck-heading">Contato</h3>
      <div class="ck-grid">
        ${checkoutField("name", "Nome", 'type="text" autocomplete="given-name"')}
        ${checkoutField("surname", "Sobrenome", 'type="text" autocomplete="family-name"')}
        ${checkoutField("cpf", "CPF", 'type="text" inputmode="numeric" autocomplete="off" maxlength="14"', "ck-full")}
        ${checkoutField("email", "E-mail", 'type="email" inputmode="email" autocomplete="email"', "ck-full")}
        ${checkoutField("phone", "Telefone (WhatsApp)", 'type="tel" inputmode="tel" autocomplete="tel-national" maxlength="15"', "ck-full")}
      </div>

      <h3 class="ck-heading">Entrega</h3>
      <div class="ck-grid">
        ${checkoutField("cep", "CEP", 'type="text" readonly tabindex="-1"', "ck-full ck-locked")}
        ${checkoutField("street", "Endereço", 'type="text" autocomplete="address-line1"', "ck-wide")}
        ${checkoutField("number", "Número", 'type="text" autocomplete="off" maxlength="10"')}
        ${checkoutField("complement", "Apartamento, bloco etc. (opcional)", 'type="text" autocomplete="address-line2"')}
        ${checkoutField("neighborhood", "Bairro", 'type="text" autocomplete="address-level3"')}
        ${checkoutField("city", "Cidade", 'type="text" readonly tabindex="-1"', "ck-locked")}
        ${checkoutField("state", "Estado", 'type="text" readonly tabindex="-1"', "ck-locked")}
      </div>
      <p class="ck-note">CEP, cidade e estado vêm do cálculo do frete. Para trocar, volte ao carrinho e calcule de novo.</p>

      <dl class="checkout-total"><div><dt>Total com frete</dt><dd data-checkout-total></dd></div></dl>
      <p class="checkout-error" role="alert" hidden></p>
      <button class="buy-now-button checkout-submit" type="submit">PAGAR COM MERCADO PAGO</button>
      <button class="cart-link" type="button" data-checkout-whatsapp>ENVIAR PEDIDO PELO WHATSAPP</button>
      <p class="cart-note">Para pagar, seus dados serão enviados ao Mercado Pago. Se escolher WhatsApp, eles serão incluídos na mensagem para a loja.</p>
    </form>`;
  document.body.appendChild(checkoutModal);

  const form = checkoutModal.querySelector("form");

  // Máscaras e memória dos campos (se fechar sem querer, o que foi digitado continua lá)
  form.addEventListener("input", (event) => {
    const field = event.target;
    if (field.readOnly) return;
    if (field.name === "cpf") field.value = maskCpf(field.value);
    if (field.name === "phone") field.value = maskPhone(field.value);
    if (field.name in checkoutData) checkoutData[field.name] = field.value;
    field.removeAttribute("aria-invalid");
    field.removeAttribute("aria-describedby");
    form.querySelector(".checkout-error").hidden = true;
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submitCheckout(form);
  });

  form.querySelector("[data-checkout-whatsapp]").addEventListener("click", () => {
    submitCheckout(form, false);
  });

  checkoutModal.addEventListener("click", (event) => {
    if (event.target.closest("[data-checkout-close]")) closeCheckoutModal();
  });

  checkoutModal.addEventListener("close", () => {
    document.body.style.overflow = "";
    if (checkoutOpener && document.contains(checkoutOpener)) checkoutOpener.focus();
  });
}

/** Abre a tela de dados, já com CEP, rua, bairro, cidade e estado vindos do cálculo do frete. */
function openCheckoutModal() {
  if (!checkoutModal) buildCheckoutModal();
  const form = checkoutModal.querySelector("form");

  // Se o CEP mudou desde a última vez, as sugestões de rua e bairro são refeitas (o número e o complemento são do cliente)
  if (checkoutData.cep !== cartShipping.cep) {
    checkoutData.cep = cartShipping.cep;
    checkoutData.street = cartShipping.street;
    checkoutData.neighborhood = cartShipping.neighborhood;
    checkoutData.number = "";
    checkoutData.complement = "";
  }

  Object.keys(checkoutData).forEach((key) => {
    if (key !== "cep") form.elements[key].value = checkoutData[key];
  });
  form.elements.cep.value = maskCep(cartShipping.cep);
  form.elements.city.value = cartShipping.city;
  form.elements.state.value = UF_NAMES[cartShipping.uf] || cartShipping.uf;
  checkoutModal.querySelector("[data-checkout-total]").textContent = getCartTotals().totalText;
  form.querySelector(".checkout-error").hidden = true;

  checkoutOpener = document.activeElement;
  checkoutModal.showModal();
  document.body.style.overflow = "hidden";
  form.elements.name.focus();
}

function closeCheckoutModal() {
  if (checkoutModal?.open) checkoutModal.close();
}

/**
 * Valida os dados e inicia o checkout do Mercado Pago ou abre o pedido completo no WhatsApp.
 *
 * @param {HTMLFormElement} form
 * @returns {void}
 */
async function submitCheckout(form, useMercadoPago = true) {
  const clean = (text) => String(text).trim().replace(/\s+/g, " ");
  const name = clean(checkoutData.name);
  const surname = clean(checkoutData.surname);
  const email = clean(checkoutData.email);
  const street = clean(checkoutData.street);
  const number = clean(checkoutData.number);
  const complement = clean(checkoutData.complement);
  const neighborhood = clean(checkoutData.neighborhood);
  const phoneDigits = checkoutData.phone.replace(/\D/g, "");

  let problem = "", field = null;
  if (!name) { problem = "Digite o seu nome."; field = "name"; }
  else if (!surname) { problem = "Digite o seu sobrenome."; field = "surname"; }
  else if (!isValidCpf(checkoutData.cpf)) { problem = "CPF inválido. Confira os números."; field = "cpf"; }
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { problem = "E-mail inválido. Confira o endereço."; field = "email"; }
  else if (phoneDigits.length < 10 || Number(phoneDigits.slice(0, 2)) < 11) { problem = "Telefone inválido. Informe o DDD e o número."; field = "phone"; }
  else if (street.length < 3) { problem = "Digite o endereço (rua ou avenida)."; field = "street"; }
  else if (!/\d|^s\/?n$|sem n[úu]mero/i.test(number)) { problem = "Digite o número da casa ou do prédio (ou s/n)."; field = "number"; }
  else if (neighborhood.length < 2) { problem = "Digite o bairro."; field = "neighborhood"; }

  form.querySelectorAll("[aria-invalid]").forEach((input) => {
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
  });

  if (problem) {
    const error = form.querySelector(".checkout-error");
    error.textContent = problem;
    error.hidden = false;
    error.id = "ck-error";
    form.elements[field].setAttribute("aria-invalid", "true");
    form.elements[field].setAttribute("aria-describedby", "ck-error");
    form.elements[field].focus();
    return;
  }

  const lines = cart.map((line) => {
    const product = findProduct(line.name);
    const unit = parsePrice(product.price);
    const link = getProductLink(product);
    const color = line.color || product.color;
    return `• ${line.qty}x ${line.name}${line.size ? ` — Tam. ${line.size}` : ""}${color ? ` — Cor: ${color}` : ""} — ${unit === null ? "preço a combinar" : formatBRL(unit * line.qty)}${link ? `\n  ${link}` : ""}`;
  });
  const totals = getCartTotals();
  const cep = maskCep(cartShipping.cep);
  const address = `${street}, ${number}${complement ? `, ${complement}` : ""} — ${neighborhood} — ${cartShipping.city}/${cartShipping.uf} — CEP ${cep}`;
  const message = [
    "Olá! Quero finalizar meu pedido na ALUZ:",
    "",
    ...lines,
    "",
    `Subtotal: ${totals.subtotalText}`,
    `Frete (CEP ${cep} — ${cartShipping.city}/${cartShipping.uf}): ${totals.shippingText} — prazo ${cartShipping.days}`,
    `Total: ${totals.totalText}`,
    "",
    "DADOS PARA ENTREGA",
    `Nome: ${name} ${surname}`,
    `CPF: ${maskCpf(checkoutData.cpf)}`,
    `E-mail: ${email}`,
    `Telefone: ${maskPhone(checkoutData.phone)}`,
    `Endereço: ${address}`
  ].join("\n");

  if (!useMercadoPago) {
    trackEvent("pedido_whatsapp", { itens: totals.units, valor: totals.totalText });
    window.open(getOrderLink(message), "_blank", "noopener");
    closeCheckoutModal();
    return;
  }

  if (cart.some((line) => parsePrice(findProduct(line.name).price) === null)) {
    const error = form.querySelector(".checkout-error");
    error.textContent = "Há produtos sem preço definido. Remova-os do carrinho para pagar pelo Mercado Pago.";
    error.hidden = false;
    return;
  }

  const submitButton = form.querySelector(".checkout-submit");
  const whatsappButton = form.querySelector("[data-checkout-whatsapp]");
  const error = form.querySelector(".checkout-error");
  submitButton.disabled = true;
  whatsappButton.disabled = true;
  submitButton.textContent = "CONECTANDO AO MERCADO PAGO...";
  error.hidden = true;

  try {
    const response = await fetch("/api/create-preference", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: cart.map(({ name, size, color, qty }) => ({ name, size, color, qty })),
        cep: cartShipping.cep,
        customer: {
          name,
          surname,
          cpf: checkoutData.cpf.replace(/\D/g, ""),
          email,
          phone: phoneDigits,
          street,
          number,
          complement,
          neighborhood
        }
      })
    });
    const contentType = response.headers.get("content-type") || "";
    let result;
    try {
      result = await response.json();
    } catch (parseError) {
      console.error("[ALUZ] Resposta inválida do endpoint de pagamento.", {
        status: response.status,
        contentType,
        error: parseError
      });
      throw new Error(
        response.status === 404 || contentType.includes("text/html")
          ? "O endpoint do pagamento não foi encontrado. Publique o projeto na Vercel incluindo a pasta api/."
          : "O servidor de pagamento retornou uma resposta vazia ou inválida. Confira os logs da função na Vercel."
      );
    }
    if (!response.ok) {
      throw new Error(result && typeof result.error === "string"
        ? result.error
        : "Não foi possível iniciar o pagamento.");
    }
    if (!result || typeof result.init_point !== "string") {
      throw new Error("O servidor não retornou o link de pagamento. Confira os logs da função na Vercel.");
    }

    const checkoutUrl = new URL(result.init_point);
    if (
      checkoutUrl.protocol !== "https:" ||
      !["www.mercadopago.com.br", "www.mercadopago.com", "sandbox.mercadopago.com", "sandbox.mercadopago.com.br"].includes(checkoutUrl.hostname)
    ) {
      throw new Error("O Mercado Pago retornou um endereço de pagamento inválido.");
    }

    trackEvent("checkout_mercadopago", { itens: totals.units, valor: totals.totalText });
    window.location.assign(checkoutUrl.href);
  } catch (requestError) {
    console.error("[ALUZ] Não foi possível criar o checkout do Mercado Pago.", requestError);
    error.textContent = requestError instanceof Error
      ? requestError.message
      : "Não foi possível iniciar o pagamento. Tente novamente ou envie o pedido pelo WhatsApp.";
    error.hidden = false;
    submitButton.disabled = false;
    whatsappButton.disabled = false;
    submitButton.textContent = "PAGAR COM MERCADO PAGO";
  }
}

// Botões "Colocar no carrinho" / "Comprar já" (nos cards, no detalhe e nas medidas), escolha de tamanho e atalho do aviso.
// Um único listener no document, porque esses botões são recriados via innerHTML a cada renderização.
document.addEventListener("click", (event) => {
  const chip = event.target.closest(".size-chip");
  if (chip) {
    const picker = chip.closest(".size-picker");
    picker.querySelectorAll(".size-chip").forEach((other) => {
      other.classList.toggle("active", other === chip);
      other.setAttribute("aria-pressed", String(other === chip));
    });
    return;
  }

  const trigger = event.target.closest("[data-cart-action]");
  if (!trigger) return;
  const action = trigger.dataset.cartAction;

  if (action === "open") {
    goToView("carrinho");
    closeMenu();
    return;
  }

  const product = products[Number(trigger.dataset.productIndex)];
  if (!product || product.soldOut) return;

  // Cor e tamanho podem ser escolhidos no carrinho caso não tenham sido selecionados antes.
  const picker = trigger.closest(".detail-info")?.querySelector(".size-picker");
  const size = picker?.querySelector(".size-chip.active")?.dataset.size || "";
  const colorPicker = trigger.closest(".detail-info")?.querySelector(".color-picker");
  const color = colorPicker?.querySelector(".color-chip.active")?.dataset.color || "";

  const added = addToCart(product, size, color);
  if (added) trackEvent("add_carrinho", { produto: product.name, tamanho: size || "-", cor: color || "-" });
  if (action === "buy") {
    goToView("carrinho"); // "Comprar já": vai direto para o pedido
    closeMenu();
  } else {
    showCartToast(added
      ? `${product.name}${size ? ` (${size})` : ""}${color ? ` — ${color}` : ""} no carrinho`
      : "Você já tem no carrinho todas as unidades disponíveis dessa peça.");
  }
});

// Ações dentro do carrinho: quantidade, remover, esvaziar, continuar comprando e finalizar
cartContent.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const row = button.closest("[data-cart-index]");
  const line = row ? cart[Number(row.dataset.cartIndex)] : null;

  // O carrinho é redesenhado a cada mudança (saveCart); sem devolver o foco, quem usa o teclado "cai" no topo da página.
  if (button.dataset.cartQty && line) {
    const rowIndex = cart.indexOf(line);
    line.qty = Math.min(getMaxQty(findProduct(line.name), line.size), Math.max(1, line.qty + Number(button.dataset.cartQty)));
    saveCart();
    // Devolve o foco ao mesmo botão (+ ou −); se ele ficou desativado (chegou ao estoque), usa o outro
    const sameButton = cartContent.querySelector(`[data-cart-index="${rowIndex}"] [data-cart-qty="${button.dataset.cartQty}"]`);
    (sameButton && !sameButton.disabled ? sameButton : cartContent.querySelector(`[data-cart-index="${rowIndex}"] [data-cart-qty]:not(:disabled)`))?.focus();
  } else if (button.hasAttribute("data-cart-remove") && line) {
    cart.splice(cart.indexOf(line), 1);
    saveCart();
    (cartContent.querySelector("[data-cart-remove]") || cartContent.querySelector("[data-cart-shop]"))?.focus(); // próximo "Remover" ou, se esvaziou, "Ver produtos"
  } else if (button.hasAttribute("data-cart-clear")) {
    cart = [];
    saveCart();
  } else if (button.hasAttribute("data-cart-shop")) {
    goToView("pronto-entrega");
  } else if (button.hasAttribute("data-cart-checkout")) {
    checkout();
  }
});

// Troca de tamanho de um item; se já existir a mesma peça nesse tamanho, as duas linhas viram uma só
cartContent.addEventListener("change", (event) => {
  const colorSelect = event.target.closest("select[data-cart-color]");
  if (colorSelect) {
    const rowIndex = Number(colorSelect.closest("[data-cart-index]").dataset.cartIndex);
    const line = cart[rowIndex];
    line.color = colorSelect.value;
    const twin = cart.find((item) => item !== line && item.name === line.name && item.size === line.size && item.color === line.color);
    if (twin) {
      twin.qty = Math.min(getMaxQty(findProduct(line.name), twin.size), twin.qty + line.qty);
      cart.splice(cart.indexOf(line), 1);
    }
    saveCart();
    (cartContent.querySelector(`[data-cart-index="${rowIndex}"] select[data-cart-color]`) || cartContent.querySelector("select[data-cart-color]"))?.focus();
    return;
  }

  const select = event.target.closest("select[data-cart-size]");
  if (!select) return;
  const rowIndex = Number(select.closest("[data-cart-index]").dataset.cartIndex);
  const line = cart[rowIndex];
  line.size = select.value;
  const lineProduct = findProduct(line.name);
  line.qty = Math.min(line.qty, Math.max(1, getMaxQty(lineProduct, line.size))); // o novo tamanho pode ter menos estoque
  const twin = cart.find((item) => item !== line && item.name === line.name && item.size === line.size && item.color === line.color);
  if (twin) {
    twin.qty = Math.min(getMaxQty(lineProduct, twin.size), twin.qty + line.qty);
    cart.splice(cart.indexOf(line), 1);
  }
  saveCart();
  // Devolve o foco ao seletor de tamanho (a linha pode ter se fundido com outra; nesse caso foca o seletor que sobrou na mesma posição)
  (cartContent.querySelector(`[data-cart-index="${rowIndex}"] select`) || cartContent.querySelector("select[data-cart-size]"))?.focus();
});

// CEP: aplica a máscara e guarda o valor (sem redesenhar, para não perder o foco ao digitar).
// Se o CEP muda depois de calculado, o frete antigo deixa de valer.
cartContent.addEventListener("input", (event) => {
  if (event.target.id !== "cart-cep") return;
  event.target.value = maskCep(event.target.value);
  cartCep = event.target.value;
  cartShippingMsg = "";
  if (cartShipping && cartShipping.cep !== cartCep.replace(/\D/g, "")) cartShipping = null;
  refreshCartSummary();
});

// Enter no campo de CEP (ou toque em CALCULAR) calcula o frete
cartContent.addEventListener("submit", (event) => {
  if (!event.target.matches("[data-cart-shipping-form]")) return;
  event.preventDefault();
  calculateShipping();
});

saveCart(); // desenha o contador do menu com o carrinho salvo

// ================================= STEP 8.3: Ensaio de Fotos (galeria e lightbox) =================================

const photoshootGallery = document.querySelector("#photoshoot-gallery"); // Container da galeria (preenchido por renderPhotoshoot)

/**
 * Desenha a galeria do ensaio a partir de `photoshoot` (data.js).
 *
 * @returns {void}
 */
function renderPhotoshoot() {
  photoshootGallery.innerHTML = photoshoot.map((photo, index) => {
    return `
      <figure class="photoshoot-item" data-photo-index="${index}">
        <button class="photoshoot-open" type="button" aria-label="Abrir a foto ${index + 1}">
          <img src="${esc(photo.file)}" alt="${esc(photo.alt)}" loading="lazy">
        </button>
        <figcaption>${String(index + 1).padStart(2, "0")}</figcaption>
      </figure>`;
  }).join("");
}

function renderHome() {
  const product = products.find((item) => item.slug === "polo-aluz");
  if (!product) throw new Error("O produto Polo ALUZ é necessário para montar os cards da página inicial.");

  const homePhotoItems = photoshoot.map((photo, index) => `
    <figure class="home-photo-item" data-photo-index="${index}">
      <button class="home-photo-open" type="button" aria-label="Ampliar foto ${index + 1} do ensaio">
        <img src="${esc(photo.file)}" alt="${esc(photo.alt)}" draggable="false" loading="${index === 0 ? "eager" : "lazy"}" decoding="async">
      </button>
    </figure>
  `).join("");
  const homePhotoCopies = photoshoot.map((photo, index) => `
    <figure class="home-photo-item" data-photo-index="${index}">
      <div class="home-photo-open">
        <img src="${esc(photo.file)}" alt="" draggable="false" loading="lazy" decoding="async">
      </div>
    </figure>
  `).join("");
  homePhotosTrack.innerHTML = `
    <div class="home-photo-group">${homePhotoItems}</div>
    <div class="home-photo-group home-photo-copy-group" aria-hidden="true">${homePhotoCopies}</div>
  `;

  homeProducts.innerHTML = (product.colors || []).map((color) => {
    const gallery = getColorGallery(product, color.name);
    const image = gallery.find((photo) => photo.includes("_frente2")) || gallery[0] || product.image;
    return `
      <button class="home-product-card" type="button" data-color="${esc(color.name)}">
        <span class="home-product-image">
          <img src="${esc(image)}" alt="">
        </span>
        <span class="home-product-copy">
          <span class="home-product-name">POLO ${esc(color.name.toUpperCase())}</span>
          <span class="home-product-price">${esc(getPriceLabel(product))}</span>
        </span>
      </button>
    `;
  }).join("");

  homeProducts.querySelectorAll(".home-product-card").forEach((card) => {
    card.addEventListener("click", () => {
      showView("pronto-entrega", false); // openProductDetail já grava a rota (uma entrada só no histórico)
      openProductDetail(product, card.dataset.color);
    });
  });
}

/** Refaz a numeração (01, 02...) das fotos que continuam visíveis, depois que uma foto sem arquivo é escondida. */
function renumberPhotoshoot() {
  photoshootGallery.querySelectorAll(".photoshoot-item:not([hidden]) figcaption").forEach((caption, position) => {
    caption.textContent = String(position + 1).padStart(2, "0");
  });
}

// Lightbox: um <dialog> nativo (já traz foco preso, tecla Esc e fundo escurecido) criado uma vez e reaproveitado por todas as fotos
const lightbox = document.createElement("dialog");
lightbox.className = "lightbox";
lightbox.setAttribute("aria-label", "Foto do ensaio ampliada");
lightbox.innerHTML = `
  <div class="lightbox-inner">
    <button class="lightbox-close" type="button" aria-label="Fechar">×</button>
    <button class="lightbox-nav lightbox-prev" type="button" aria-label="Foto anterior">‹</button>
    <figure class="lightbox-figure">
      <img class="lightbox-image" alt="">
      <figcaption class="lightbox-count" aria-live="polite"></figcaption>
    </figure>
    <button class="lightbox-nav lightbox-next" type="button" aria-label="Próxima foto">›</button>
  </div>`;
document.body.appendChild(lightbox);

const lightboxImage = lightbox.querySelector(".lightbox-image");
const lightboxCount = lightbox.querySelector(".lightbox-count");
let lightboxOrder = []; // índices (em `photoshoot`) das fotos visíveis, na ordem da galeria
let lightboxPos   = 0;  // posição atual dentro de lightboxOrder

/**
 * Mostra uma foto no lightbox (a navegação dá a volta: depois da última vem a primeira).
 *
 * @param {number} position - Posição em lightboxOrder
 * @returns {void}
 */
function showLightboxPhoto(position) {
  lightboxPos = (position + lightboxOrder.length) % lightboxOrder.length;
  const photo = photoshoot[lightboxOrder[lightboxPos]];
  lightboxImage.src = photo.file;
  lightboxImage.alt = photo.alt;
  lightboxCount.textContent = `${lightboxPos + 1} / ${lightboxOrder.length}`;
  lightbox.classList.toggle("is-single", lightboxOrder.length < 2); // com uma foto só, as setas somem
}

/**
 * Abre o lightbox na foto clicada.
 *
 * @param {number} photoIndex - Índice da foto em `photoshoot`
 * @returns {void}
 */
function openLightbox(photoIndex) {
  lightboxOrder = [...photoshootGallery.querySelectorAll(".photoshoot-item:not([hidden])")].map((figure) => Number(figure.dataset.photoIndex));
  if (lightboxOrder.length === 0) return;
  lightbox.showModal();
  showLightboxPhoto(Math.max(0, lightboxOrder.indexOf(photoIndex)));
}

photoshootGallery.addEventListener("click", (event) => {
  const figure = event.target.closest(".photoshoot-item");
  if (!figure) return;
  openLightbox(Number(figure.dataset.photoIndex));
});

let homeDragPointerId = null;
let homeDragTarget = null;
let homeDragStartX = 0;
let homeDragStartScroll = 0;
let homeDragMoved = false;

homePhotosTrack.addEventListener("pointerdown", (event) => {
  const photo = event.target.closest(".home-photo-item");
  if (event.pointerType !== "mouse" || event.button !== 0 || !photo) return;
  homeDragPointerId = event.pointerId;
  homeDragTarget = photo;
  homeDragStartX = event.clientX;
  homeDragStartScroll = homePhotosTrack.scrollLeft;
  homeDragMoved = false;
  homePhotosTrack.classList.add("is-dragging");
  photo.setPointerCapture(event.pointerId);
});

homePhotosTrack.addEventListener("dragstart", (event) => event.preventDefault());

homePhotosTrack.addEventListener("pointermove", (event) => {
  if (event.pointerId !== homeDragPointerId) return;
  const distance = event.clientX - homeDragStartX;
  if (Math.abs(distance) > 6) homeDragMoved = true;
  if (homeDragMoved) {
    event.preventDefault();
    homePhotosTrack.scrollLeft = homeDragStartScroll - distance;
    homeAutoScrollPosition = homePhotosTrack.scrollLeft;
  }
});

homePhotosTrack.addEventListener("pointerup", (event) => {
  if (event.pointerId !== homeDragPointerId) return;
  if (homeDragTarget.hasPointerCapture(event.pointerId)) homeDragTarget.releasePointerCapture(event.pointerId);
  homePhotosTrack.classList.remove("is-dragging");
  if (homeDragMoved) {
    const firstPhoto = homePhotosTrack.querySelector(".home-photo-item:not([hidden])");
    if (firstPhoto) {
      const gap = Number.parseFloat(getComputedStyle(firstPhoto.parentElement).columnGap) || 0;
      const photoWidth = firstPhoto.getBoundingClientRect().width;
      const photoStep = photoWidth + gap;
      const photoIndex = Math.round(homePhotosTrack.scrollLeft / photoStep);
      homePhotosTrack.scrollLeft = photoIndex * photoStep;
      homeAutoScrollPosition = homePhotosTrack.scrollLeft;
    }
  }
  homeDragPointerId = null;
  homeDragTarget = null;
});

homePhotosTrack.addEventListener("pointercancel", () => {
  homePhotosTrack.classList.remove("is-dragging");
  homeDragPointerId = null;
  homeDragTarget = null;
  homeDragMoved = false;
});

homePhotosTrack.addEventListener("click", (event) => {
  if (homeDragMoved) {
    event.preventDefault();
    homeDragMoved = false;
    return;
  }
  const photo = event.target.closest(".home-photo-item");
  if (photo) openLightbox(Number(photo.dataset.photoIndex));
});

let homeAutoPaused = false;
let homeUserPaused = false;   // botão "Pausar"
let homePointerHover = false;
let homeTouchActive = false;
let homeFocusWithin = false;
let homeVisible = false;      // a animação só roda com a Home na tela
let homeLoopWidth = 0;        // largura de um grupo de fotos (medida só quando o tamanho muda)
let homeAutoScrollPosition = null;
let homeAutoLastFrame = 0;
let homeAutoFrame = 0;
let homeTouchTimer;
const homeMotionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
const homePauseButton = document.querySelector(".home-pause");

function animateHomePhotos(timestamp) {
  const elapsed = homeAutoLastFrame ? Math.min(timestamp - homeAutoLastFrame, 50) : 0;
  homeAutoLastFrame = timestamp;
  if (homeLoopWidth > 0 && elapsed > 0) {
    homeAutoScrollPosition = ((homeAutoScrollPosition ?? homePhotosTrack.scrollLeft) + elapsed * 0.03) % homeLoopWidth;
    homePhotosTrack.scrollLeft = homeAutoScrollPosition;
  }
  homeAutoFrame = requestAnimationFrame(animateHomePhotos);
}

/** Liga ou desliga a animação conforme a visibilidade, as pausas e a preferência de movimento. */
function syncHomeAnimation() {
  cancelAnimationFrame(homeAutoFrame);
  homeAutoFrame = 0;
  homeAutoLastFrame = 0;
  homeAutoScrollPosition = null; // retoma de onde o visitante deixou
  if (homeVisible && !homeAutoPaused && !homeMotionPreference.matches) {
    homeAutoFrame = requestAnimationFrame(animateHomePhotos);
  }
}

function updateHomeAutoPause() {
  homeAutoPaused = homeUserPaused || homePointerHover || homeTouchActive || homeFocusWithin;
  syncHomeAnimation();
}

homePauseButton.addEventListener("click", () => {
  homeUserPaused = !homeUserPaused;
  homePauseButton.textContent = homeUserPaused ? "Retomar" : "Pausar";
  updateHomeAutoPause();
});

new ResizeObserver(() => {
  const [first, second] = homePhotosTrack.querySelectorAll(".home-photo-group");
  homeLoopWidth = second ? second.offsetLeft - first.offsetLeft : 0;
}).observe(homePhotosTrack);

new IntersectionObserver(([entry]) => {
  homeVisible = entry.isIntersecting;
  syncHomeAnimation();
}).observe(homePhotosTrack);

homePhotosTrack.addEventListener("pointerenter", (event) => {
  if (event.pointerType === "mouse") {
    homePointerHover = true;
    updateHomeAutoPause();
  }
});

homePhotosTrack.addEventListener("pointerleave", (event) => {
  if (event.pointerType === "mouse") {
    homePointerHover = false;
    updateHomeAutoPause();
  }
});

homePhotosTrack.addEventListener("focusin", () => {
  homeFocusWithin = true;
  updateHomeAutoPause();
});
homePhotosTrack.addEventListener("focusout", (event) => {
  if (!homePhotosTrack.contains(event.relatedTarget)) {
    homeFocusWithin = false;
    updateHomeAutoPause();
  }
});
homePhotosTrack.addEventListener("touchstart", () => {
  clearTimeout(homeTouchTimer);
  homeTouchActive = true;
  updateHomeAutoPause();
}, { passive: true });

// Espera 2s depois do toque, para não cortar a inércia da rolagem
function resumeAfterTouch() {
  clearTimeout(homeTouchTimer);
  homeTouchTimer = setTimeout(() => {
    homeTouchActive = false;
    updateHomeAutoPause();
  }, 2000);
}
homePhotosTrack.addEventListener("touchend", resumeAfterTouch, { passive: true });
homePhotosTrack.addEventListener("touchcancel", resumeAfterTouch, { passive: true });

homeMotionPreference.addEventListener("change", syncHomeAnimation);

lightbox.addEventListener("click", (event) => {
  // O lightbox ocupa a tela toda, então as áreas vazias ao redor da foto também fecham a janela
  if (event.target === lightbox || event.target.matches(".lightbox-inner, .lightbox-figure") || event.target.closest(".lightbox-close")) {
    lightbox.close(); // clique no fundo escuro ou no "×"
  } else if (event.target.closest(".lightbox-prev")) {
    showLightboxPhoto(lightboxPos - 1);
  } else if (event.target.closest(".lightbox-next")) {
    showLightboxPhoto(lightboxPos + 1);
  }
});

lightbox.addEventListener("keydown", (event) => {
  if (event.key === "ArrowLeft") showLightboxPhoto(lightboxPos - 1);
  if (event.key === "ArrowRight") showLightboxPhoto(lightboxPos + 1);
});

// No celular: arrastar o dedo para o lado troca de foto
let lightboxTouchX = null;
lightbox.addEventListener("touchstart", (event) => { lightboxTouchX = event.changedTouches[0].clientX; }, { passive: true });
lightbox.addEventListener("touchend", (event) => {
  if (lightboxTouchX === null) return;
  const delta = event.changedTouches[0].clientX - lightboxTouchX;
  lightboxTouchX = null;
  if (Math.abs(delta) > 50) showLightboxPhoto(lightboxPos + (delta < 0 ? 1 : -1));
}, { passive: true });

// Foto que não carrega dentro do lightbox: avisa no contador em vez de deixar a tela vazia
lightboxImage.addEventListener("error", () => { lightboxCount.textContent += " — foto indisponível"; });

renderPhotoshoot();
renderHome();

// ================================= STEP 9: Eventos e estado inicial =================================

// Cada botão da barra lateral abre a view indicada no seu `data-view`
sideSectionButtons.forEach((button) => {
  button.addEventListener("click", (event) => {
    if (isModifiedClick(event)) return;
    event.preventDefault();
    goToView(button.dataset.view);
    closeMenu(); // no celular, fecha o menu depois de escolher a seção
  });
});

// Clicar na logo leva de volta à página inicial
brandButton.addEventListener("click", (event) => {
  if (isModifiedClick(event)) return;
  event.preventDefault();
  goToView("inicio");
  closeMenu();
});

// Busca: filtra os produtos enquanto o visitante digita.
// - Com texto: garante que o catálogo esteja aberto (fechando qualquer detalhe) e redesenha a lista.
// - Sem texto (campo apagado): se já está no catálogo, volta a mostrar todas as peças;
//   em outra view, não faz nada (não tira o visitante de onde ele está).
searchInput.addEventListener("input", () => {
  const hasTerm = normalizeText(searchInput.value) !== "";

  if (hasTerm) {
    showView("pronto-entrega"); // abre o catálogo, fecha o detalhe e já chama renderProducts()
  } else if (!catalogView.hidden) {
    closeProductDetail();
    renderProducts();
  }
});

document.querySelector(".skip-link").addEventListener("click", focusViewTitle);

// Foto que não carrega (arquivo ausente ou nome diferente): troca o ícone de imagem quebrada pela silhueta da peça.
// Vale para as <img> com data-slug (fotos principais) e para as miniaturas (que somem); o evento "error" não "borbulha", por isso a escuta é na fase de captura.
document.addEventListener("error", (event) => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement)) return;

  // Miniatura cuja foto não carrega: some, em vez de mostrar o ícone de imagem quebrada
  const thumbnail = image.closest(".detail-thumbnail");
  if (thumbnail) {
    thumbnail.style.display = "none";
    return;
  }

  // Foto do ensaio cujo arquivo não existe: some da galeria e a numeração é refeita
  const figure = image.closest(".photoshoot-item, .home-photo-item");
  if (figure) {
    figure.hidden = true;
    if (figure.classList.contains("photoshoot-item")) renumberPhotoshoot();
    return;
  }

  if (!image.dataset.slug) return;
  const product = products.find((item) => item.slug === image.dataset.slug);
  if (product) image.outerHTML = garmentHTML(product);
}, true);

// Botão voltar/avançar do navegador (ou um endereço alterado à mão): monta a tela do novo endereço
window.addEventListener("hashchange", () => {
  const route = readRouteFromUrl();
  if (canonicalRoute(route) === canonicalRoute(currentRoute)) return; // foi o próprio site que mudou o hash
  closeCheckoutModal(); // se a tela de finalização estava aberta, ela não deve ficar por cima da nova tela
  applyRoute(route);
});

// Estado inicial ao carregar a página: abre a tela indicada no endereço (um link de produto, por exemplo)
// ou, sem hash, o catálogo de produtos.
applyRoute(readRouteFromUrl());

// ================================= STEP 10: Menu hambúrguer (mobile) =================================
// Em telas até 900px a barra lateral vira uma barra no topo e o menu (busca + seções) fica escondido
// até o visitante tocar no botão hambúrguer. No desktop o botão não aparece e nada disso tem efeito visual.

// Mesma largura do breakpoint mobile em styles.css (se mudar lá, mude aqui)
const MOBILE_MENU_QUERY = window.matchMedia("(max-width: 900px)");

/**
 * Abre ou fecha o menu mobile.
 *
 * @param {boolean} open - true para abrir, false para fechar
 * @returns {void}
 *
 * Side Effects:
 *  - Alterna a classe `menu-open` na barra lateral (o CSS mostra/esconde o painel e anima o ícone)
 *  - Atualiza aria-expanded e aria-label do botão, para leitores de tela
 */
function setMenuOpen(open) {
  sidebar.classList.toggle("menu-open", open);
  menuToggle.setAttribute("aria-expanded", String(open));
  menuToggle.setAttribute("aria-label", open ? "Fechar menu" : "Abrir menu");
}

/** Atalho para fechar o menu (seguro de chamar mesmo quando ele já está fechado). */
function closeMenu() {
  setMenuOpen(false);
}

// Botão hambúrguer: alterna entre aberto e fechado
menuToggle.addEventListener("click", () => {
  setMenuOpen(!sidebar.classList.contains("menu-open"));
});

cartToggle.addEventListener("click", () => {
  goToView("carrinho");
  closeMenu();
});

// Tocar em qualquer lugar fora da barra do topo fecha o menu
document.addEventListener("click", (event) => {
  if (!sidebar.contains(event.target)) closeMenu();
});

// Esc fecha o menu e devolve o foco ao botão
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && sidebar.classList.contains("menu-open")) {
    closeMenu();
    menuToggle.focus();
  }
});

// Enter na busca: fecha o menu para mostrar os resultados (e, no celular, recolhe o teclado)
searchInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  closeMenu();
  if (MOBILE_MENU_QUERY.matches) searchInput.blur();
});

// Se a tela for alargada (ex.: girar o aparelho) com o menu aberto, volta ao estado fechado
MOBILE_MENU_QUERY.addEventListener("change", (event) => {
  if (!event.matches) closeMenu();
});

// ================================= STEP 11: Intro animada =================================
/* ===== Intro ===== */
// Elemento da intro (#intro). Ele pode já ter sido removido pelo script inline do index.html
// quando o visitante já viu a intro nesta sessão — nesse caso `intro` é null e o bloco abaixo não roda.
const intro = document.querySelector("#intro");

if (intro && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
  intro.remove();
} else if (intro) {
  const INTRO_MS = 1500; // quanto tempo a intro fica na tela antes de abrir o site

  /**
   * Encerra a intro: dispara a animação de saída e remove o elemento do DOM.
   *
   * É segura para ser chamada várias vezes (timer, clique e tecla): se a classe "sai"
   * já foi aplicada, retorna imediatamente. Grava em `sessionStorage` que a intro foi vista,
   * para não repeti-la até o visitante fechar a aba.
   *
   * @returns {void}
   *
   * Side Effects:
   *  - Adiciona a classe `sai` (fade-out via CSS)
   *  - Grava a chave "aluzIntro" no sessionStorage
   *  - Remove `#intro` do DOM após 1 segundo (tempo da transição de saída)
   */
  function endIntro() {
    if (intro.classList.contains("sai")) return; // Já está saindo: evita executar duas vezes
    intro.classList.add("sai");
    try { sessionStorage.setItem("aluzIntro", "1"); } catch (e) {} // try/catch: o storage pode estar bloqueado (ex.: modo privado)
    setTimeout(() => intro.remove(), 1000);
  }

  // A intro termina sozinha após INTRO_MS...
  setTimeout(endIntro, INTRO_MS);
  // ...ou antes, se o visitante clicar na tela ou apertar qualquer tecla (a tecla é ouvida apenas uma vez)
  intro.addEventListener("click", endIntro);
  document.addEventListener("keydown", endIntro, { once: true });
}