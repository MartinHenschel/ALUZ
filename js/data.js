/**
 * ALUZ — Dados da loja (js/data.js)
 *
 * Este é o arquivo que você edita no dia a dia: número do WhatsApp, informações da loja
 * (Instagram, pagamento, envio, trocas), tabela de frete e a lista de produtos.
 * A lógica do site (navegação, catálogo, carrinho, pedido) fica em js/app.js.
 *
 * Importante: este arquivo precisa ser carregado ANTES de js/app.js (ver index.html).
 *
 * Para cadastrar uma peça nova, adicione um objeto em `products` (veja o tipo `Product` abaixo)
 * e coloque as fotos na pasta `fotos/`.
 */

// Número de WhatsApp da loja, no formato internacional (55 = Brasil, 47 = DDD) e sem símbolos.
// É usado para montar o link wa.me com o pedido do carrinho em getOrderLink().
const WHATSAPP_NUMBER = "5547989288039";

// Informações da loja exibidas na barra lateral e na view "Informações".
// Preencha os campos abaixo; o que ficar vazio simplesmente não aparece no site.
const SITE_INFO = {
  instagram : "aluzlab",   // usuário do Instagram, com ou sem @ (ex.: "aluz.streetwear") -> aparece um botão "Instagram"
  payment   : [],   // formas de pagamento (ex.: ["Pix", "Cartão de crédito em até 3x"]) -> bloco "Pagamento"
  shipping  : "",   // texto extra sobre o envio (ex.: "Enviamos para todo o Brasil pelos Correios.") -> aparece no bloco "Envio e prazo", acima da tabela de frete por região (que vem de SHIPPING)
  productionTime : "7 dias", // prazo de produção dos produtos feitos sob encomenda
  returns   : `Desistência: você pode desistir da compra em até 7 dias corridos após receber a peça, sem precisar explicar o motivo. Avise pelo WhatsApp (47) 98928-8039. Devolvemos o valor pago, incluindo o frete.

Defeito: se a peça chegar com defeito, avise com fotos pelo mesmo canal. Resolvemos em até 30 dias, conforme o Código de Defesa do Consumidor.`, // política de trocas e devoluções -> bloco "Trocas e devoluções"
  privacy   : "",     // política de privacidade (aceita "\n" para quebrar linha) -> bloco "Política de privacidade"
  email     : "",   // e-mail da loja (ex.: "contato@aluz.com.br") -> aparece um botão "E-mail" nos contatos
  dropsList : false,// true = mostra em "Informações" o botão "Quero ser avisado" (abre o WhatsApp pedindo entrada na lista de avisos de drops).
                    // Ligue só se você realmente for avisar os clientes: o site apenas recebe o pedido por mensagem, a lista é sua.
  faq       : []    // perguntas frequentes, uma por item: { q: "Pergunta?", a: "Resposta." } -> bloco "Perguntas frequentes"
                    // ex.: [{ q: "Quanto tempo leva a entrega?", a: "De 2 a 14 dias úteis, conforme a região." }]
};

// ---------------------------------- Frete (calculado pelo CEP do cliente) ----------------------------------
// O CEP é consultado no ViaCEP (serviço gratuito) para descobrir cidade e estado; o valor vem desta tabela, por região.
// ATENÇÃO: os valores abaixo são EXEMPLOS. Troque pelos preços que você realmente paga/cobra nos Correios ou transportadora.
const SHIPPING = {
  originUF : "SC",   // estado de onde a ALUZ envia (usa a linha "mesmoEstado")
  freeAbove: 0,      // frete grátis para compras a partir deste valor em R$ (0 = nunca é grátis). Ex.: 300
  rates: {
    mesmoEstado: { price: 18, days: "2 a 4 dias úteis" },
    sul        : { price: 25, days: "3 a 6 dias úteis" },
    sudeste    : { price: 35, days: "4 a 8 dias úteis" },
    centroOeste: { price: 45, days: "5 a 9 dias úteis" },
    nordeste   : { price: 55, days: "7 a 12 dias úteis" },
    norte      : { price: 65, days: "8 a 14 dias úteis" }
  }
};

// Região de cada estado (usada para escolher a linha da tabela acima)
const UF_REGION = {
  PR: "sul", SC: "sul", RS: "sul",
  SP: "sudeste", RJ: "sudeste", MG: "sudeste", ES: "sudeste",
  DF: "centroOeste", GO: "centroOeste", MT: "centroOeste", MS: "centroOeste",
  BA: "nordeste", SE: "nordeste", AL: "nordeste", PE: "nordeste", PB: "nordeste", RN: "nordeste", CE: "nordeste", PI: "nordeste", MA: "nordeste",
  AM: "norte", PA: "norte", AC: "norte", RO: "norte", RR: "norte", AP: "norte", TO: "norte"
};

// Nome por extenso de cada estado (mostrado na tela de finalização)
const UF_NAMES = {
  AC: "Acre", AL: "Alagoas", AP: "Amapá", AM: "Amazonas", BA: "Bahia", CE: "Ceará", DF: "Distrito Federal", ES: "Espírito Santo",
  GO: "Goiás", MA: "Maranhão", MT: "Mato Grosso", MS: "Mato Grosso do Sul", MG: "Minas Gerais", PA: "Pará", PB: "Paraíba",
  PR: "Paraná", PE: "Pernambuco", PI: "Piauí", RJ: "Rio de Janeiro", RN: "Rio Grande do Norte", RS: "Rio Grande do Sul",
  RO: "Rondônia", RR: "Roraima", SC: "Santa Catarina", SP: "São Paulo", SE: "Sergipe", TO: "Tocantins"
};

// ================================= Catálogo de produtos =================================
/**
 * Estrutura de um produto (todos os campos são strings, exceto `gallery`):
 *
 * @typedef  {Object}   Product
 * @property {string}   name               Nome exibido da peça (também identifica a peça no carrinho e na mensagem do pedido)
 * @property {string}   [slug]             Identificador usado no endereço do produto (#produto/<slug>); se omitido, é gerado a partir do nome
 * @property {string}   category           Categoria (ex.: "camiseta", "acessório", "casaco"); também define a classe do desenho placeholder `garment-<categoria>`
 * @property {string}   color              Cor da peça (aparece na linha de categoria e no rodapé do card)
 * @property {string}   [price]            Preço já formatado, ou texto como "a informar"; ignorado quando `soldOut` é true (o site mostra "VENDIDO")
 * @property {boolean}  [soldOut]          Peça vendida: troca o botão de compra por "PEÇA VENDIDA", mostra o selo VENDIDO e esmaece a foto
 * @property {string}   [image]            Arquivo da foto principal (usada na listagem); sem ela, um desenho placeholder é exibido
 * @property {string[]} [gallery]          Fotos do detalhe; a primeira é a foto principal e as demais viram miniaturas
 * @property {{name: string, gallery: string[]}[]} [colors] Opções de cor; cada uma pode ter sua própria galeria
 * @property {number|Object<string, number>} [stock]  Estoque (opcional). Número = unidades de uma peça sem tamanhos (ex.: boné, 1);
 *                                         objeto = unidades por tamanho (ex.: { P: 0, M: 2, G: 1 }). Com `stock` definido, tamanhos
 *                                         ausentes ou com 0 aparecem como esgotados, o carrinho não passa do estoque e, se não restar
 *                                         nenhuma unidade, a peça vira "vendida" sozinha. Sem `stock`, não há controle de estoque.
 * @property {Object<string, Object<string, number>>} [measures]  Tabela de medidas em cm, por tamanho e por medida.
 *                                         Ex.: { P: { largura: 52, altura: 68 }, M: { largura: 56, altura: 72 } }
 *                                         Cada peça tem as suas (ex.: calça -> { cintura: 38, comprimento: 100 }).
 *                                         O botão "MEDIDAS/RECOMENDAÇÃO" aparece se existir `measures`.
 * @property {string}   description        Texto exibido na listagem e usado como padrão no detalhe (aceita "\n")
 * @property {string}   [detailDescription] Texto adicional exibido somente no detalhe do produto
 */

/** @type {Product[]} Lista de peças do catálogo. Para cadastrar um produto novo, basta adicionar um objeto aqui. */
const products = [
  {
    name        : "Camiseta Ying Yang ALUZ",
    category    : "camiseta",
    color       : "Preto / Off-white",
    price       : "R$ 130,00",
    image       : "camiseta ying yang/camiseta ying yang/WhatsApp-Image-2026-12-01-at-20.16.05-_1_.webp",
    gallery     : [
      "camiseta ying yang/camiseta ying yang/WhatsApp-Image-2026-12-01-at-20.16.05-_1_.webp",
      "camiseta ying yang/camiseta ying yang/WhatsApp-Image-2026-12-01-at-20.16.05.webp",
      "camiseta ying yang/camiseta ying yang/WhatsApp-Image-2026-12-01-at-20.16.06.webp",
      "camiseta ying yang/camiseta ying yang/WhatsApp-Image-2026-12-01-at-20.16.06-_1_.webp"
    ],
    description : "Camiseta com composição em preto e off-white e logo ALUZ."
  },
  {
    name        : "Boné ALUZ",
    category    : "acessório",
    color       : "Preto",
    price       : "R$ 140,00",
    image       : "bone/WhatsApp Image 2026-12-01 at 20.16.40.webp",
    gallery     : [
      "bone/WhatsApp Image 2026-12-01 at 20.16.40.webp",
      "bone/WhatsApp Image 2026-12-01 at 20.16.40 (1).webp",
      "bone/WhatsApp Image 2026-12-01 at 20.16.40 (2).webp"
    ],
    description : "Boné preto com etiqueta ALUZ, pespontos contrastantes e aplicações metálicas."
  },
  {
    name        : "Polo ALUZ",
    category    : "camiseta",
    color       : "Preto / Branco",
    price       : "R$ 220,00",
    image       : "polo/polo/polo_preta_frente.webp",
    gallery     : [
      "polo/polo/polo_preta_frente.webp",
      "polo/polo/polo_preta_frente2.webp",
      "polo/polo/polo_preta_atras.webp",
      "polo/polo/polo_branca_frente.webp",
      "polo/polo/polo_branca_atras.webp"
    ],
    colors      : [
      {
        name    : "Preto",
        gallery : [
          "polo/polo/polo_preta_frente.webp",
          "polo/polo/polo_preta_frente2.webp",
          "polo/polo/polo_preta_atras.webp"
        ]
      },
      {
        name    : "Branco",
        gallery : [
          "polo/polo/polo_branca_frente.webp",
          "polo/polo/polo_branca_atras.webp"
        ]
      }
    ],
    measures    : {
      P  : { largura: 52, altura: 68 },
      M  : { largura: 56, altura: 72 },
      G  : { largura: 60, altura: 76 },
      GG : { largura: 64, altura: 80 }
    },
    description : "Polo com logo ALUZ e detalhes de estrelas, disponível em preto e branco.",
    detailDescription : "Camisa feita de malha ponto de Roma com 92% viscose e 7% elastano para um melhor caimento e conforto durante o uso. Patchwork desfiados com estampas em silk-screen na parte frontal e nas costas. Contendo também em toda a camisa costuras duplas para maior resistência e durabilidade. Podendo ocorrer pequenas variações de uma peça para outra."
  }
];

// ================================= Caminho das imagens e identificadores =================================
// pasta onde ficam as fotos (mude aqui se renomear a pasta)
const IMG_DIR = "fotos/";

/**
 * Prefixa o nome de um arquivo de imagem com a pasta de fotos.
 *
 * Mantém valores vazios (undefined/null/"") intactos, para que produtos sem imagem
 * continuem sem foto em vez de virar "fotos/undefined".
 *
 * @param {string|undefined} file - Nome do arquivo (ex.: "bone jeans.png")
 * @returns {string|undefined} Caminho completo (ex.: "fotos/bone jeans.png") ou o próprio valor vazio
 */
const withDir = (file) => (file ? IMG_DIR + file : file);

// Normaliza todos os produtos uma única vez na carga da página:
// troca os nomes de arquivo por caminhos completos (image e cada item de gallery).
products.forEach((product) => {
  product.image = withDir(product.image);
  if (product.gallery) product.gallery = product.gallery.map(withDir);
  if (product.colors) {
    product.colors.forEach((color) => {
      color.gallery = color.gallery.map(withDir);
    });
  }
});

/**
 * Transforma um texto em identificador para endereço: minúsculas, sem acentos e com hífens.
 * Ex.: "Camisa polo “EQU1L1BR1UM” V2" -> "camisa-polo-equ1l1br1um-v2"
 *
 * @param {string} text
 * @returns {string}
 */
const slugify = (text) =>
  String(text)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

// Cada produto recebe um `slug` (o que foi escrito à mão ou o gerado a partir do nome).
// Ele forma o endereço da peça e precisa ser único; se duas peças gerarem o mesmo, o aviso aparece no console.
const usedSlugs = new Set();
products.forEach((product) => {
  product.slug = product.slug || slugify(product.name);
  if (usedSlugs.has(product.slug)) {
    console.warn(`[ALUZ] Dois produtos com o mesmo slug "${product.slug}": defina um slug diferente em um deles.`);
  }
  usedSlugs.add(product.slug);
});

/**
 * Soma as unidades em estoque de uma peça. `stock` pode ser um número (peça sem tamanhos)
 * ou um objeto por tamanho (ex.: { P: 0, M: 2 }).
 *
 * @param {number|Object<string, number>} stock
 * @returns {number}
 */
const stockTotal = (stock) =>
  typeof stock === "number"
    ? Math.max(0, stock)
    : Object.values(stock).reduce((sum, qty) => sum + Math.max(0, Number(qty) || 0), 0);

// Peça com controle de estoque (`stock`) e nenhuma unidade disponível é tratada como vendida
products.forEach((product) => {
  if (product.stock !== undefined && stockTotal(product.stock) <= 0) product.soldOut = true;
});

// ================================= Ensaio de fotos =================================

/**
 * Fotos da view "Ensaio de Fotos", na ordem em que aparecem (a numeração 01, 02... é automática).
 * Para trocar, acrescentar ou tirar uma foto, edite só esta lista e coloque o arquivo na pasta `fotos/`.
 * Foto cujo arquivo não existir some da galeria sozinha, então dá para listar antes de ter o arquivo.
 *
 * "Compre o look": cada foto mostra, ao ser ampliada, as peças que têm essa mesma foto na `gallery` do produto.
 * Para ligar uma peça a uma foto sem mexer na `gallery`, use `products` com os slugs (ver `slug` em Product).
 *
 * @typedef {Object} Photo
 * @property {string}   file         Nome do arquivo em fotos/
 * @property {string}   alt          Descrição da foto (leitores de tela)
 * @property {string[]} [products]   Slugs de peças que aparecem no look, além das encontradas pela `gallery`
 */
const photoshoot = [
  { file: "polo_ ensaio.png",  alt: "Ensaio de fotos ALUZ 1", products: ["camiseta-ying-yang-aluz", "polo-aluz"] },
  { file: "polo_ensaio2.png",  alt: "Ensaio de fotos ALUZ 2", products: ["camiseta-ying-yang-aluz", "polo-aluz"] },
  { file: "polo_ensaio3.png",  alt: "Ensaio de fotos ALUZ 3", products: ["camiseta-ying-yang-aluz", "polo-aluz"] },
  { file: "polo_ensaio4.png",  alt: "Ensaio de fotos ALUZ 4", products: ["camiseta-ying-yang-aluz", "polo-aluz"] }
];

photoshoot.forEach((photo) => {
  photo.file = withDir(photo.file);
});
