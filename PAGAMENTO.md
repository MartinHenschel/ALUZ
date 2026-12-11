# Mercado Pago

O checkout usa Mercado Pago Checkout Pro. O site continua estático, e `api/create-preference.js` cria a preferência no servidor da Vercel; o Access Token nunca deve ser colocado em `js/`, `index.html` ou outro arquivo público.

## Publicação na Vercel

1. Importe este projeto na Vercel como um projeto sem framework (Other). A pasta `api/` é publicada como função Node.js.
2. Em **Settings → Environment Variables**, configure:
   - `MERCADOPAGO_ACCESS_TOKEN`: Access Token da aplicação Mercado Pago. Use credenciais de teste para validar o fluxo antes de ativar cobranças reais.
   - `SITE_URL`: URL pública HTTPS do site, sem caminho, por exemplo `https://aluz.vercel.app`.
3. Faça um novo deploy após salvar as variáveis. A rota `POST /api/create-preference` cria o checkout e redireciona o comprador ao Mercado Pago.
4. Teste o fluxo com as credenciais e contas de teste fornecidas pelo Mercado Pago antes de trocar para o Access Token de produção.

O backend valida os produtos, preços, variações e frete; os valores do catálogo e do frete também estão em `js/data.js`. Mantenha os valores correspondentes em `api/create-preference.js` sincronizados ao alterar preços, produtos, origem ou tabela de frete.

O retorno do checkout ao site não é confirmação do pagamento. Confira a situação no painel do Mercado Pago antes de separar ou enviar o pedido. A confirmação automática por webhook e o controle de estoque não estão incluídos.

O aviso de privacidade em `js/data.js` descreve o envio dos dados ao Mercado Pago e ao WhatsApp; complete-o com as informações e canais oficiais da loja antes de publicar.
