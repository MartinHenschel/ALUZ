# Mercado Pago

O checkout usa Mercado Pago Checkout Pro. O site continua estático, e `api/create-preference.js` cria a preferência no servidor da Vercel; o Access Token nunca deve ser colocado em `js/`, `index.html` ou outro arquivo público.

## Publicação na Vercel

1. Importe este projeto na Vercel como um projeto sem framework (Other). A pasta `api/` é publicada como função Node.js.
2. Em **Settings → Environment Variables**, configure:
   - `MERCADOPAGO_ACCESS_TOKEN`: Access Token da aplicação Mercado Pago. Use credenciais de teste para validar o fluxo antes de ativar cobranças reais.
   - `SITE_URL`: URL pública HTTPS do site, sem caminho, por exemplo `https://aluz.vercel.app`.
   - As variáveis do banco e do webhook estão descritas em `gestao-pedidos/README.md`.
3. Faça um novo deploy após salvar as variáveis. A rota `POST /api/create-preference` registra o pedido e cria o checkout; a confirmação de pagamento chega por `POST /api/mercadopago-webhook`.
4. Configure o evento **Payments** (payment) no painel de Webhooks do Mercado Pago para a URL `https://seu-dominio/api/mercadopago-webhook`, e salve o segredo gerado em `MERCADOPAGO_WEBHOOK_SECRET` na Vercel. O endereço também é enviado na preferência de pagamento.
5. Teste o fluxo com credenciais e contas de teste do Mercado Pago antes de trocar para o Access Token de produção.

O backend valida os produtos, preços, variações e frete; os valores do catálogo e do frete também estão em `js/data.js`. Mantenha os valores correspondentes em `api/create-preference.js` sincronizados ao alterar preços, produtos, origem ou tabela de frete.

O retorno do checkout ao site não é confirmação do pagamento. O pedido fica como aguardando pagamento até que o webhook verificado consulte o pagamento no Mercado Pago. O controle de estoque não está incluído.

O aviso de privacidade em `js/data.js` descreve o envio dos dados ao Mercado Pago e ao WhatsApp; complete-o com as informações e canais oficiais da loja antes de publicar.
