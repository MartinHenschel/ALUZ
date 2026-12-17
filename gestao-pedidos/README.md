# Gestão de pedidos ALUZ

Aplicativo independente da loja, feito para uso local no Windows. Requer Python 3; não precisa instalar bibliotecas. Com a sincronização configurada, os pedidos do checkout online são copiados para o banco SQLite deste computador.

## Iniciar

1. Abra a pasta `gestao-pedidos`.
2. Dê dois cliques em `iniciar.bat`.
3. O aplicativo abre no navegador em `http://127.0.0.1:8765`.
4. Para encerrar, feche a janela preta do aplicativo ou pressione `Ctrl+C`.

O banco SQLite é criado automaticamente em `dados/pedidos.sqlite3` e permanece no computador entre execuções. Ele usa o modo WAL, então enquanto o aplicativo está aberto aparecem também os arquivos `pedidos.sqlite3-wal` e `-shm`: isso é normal.

### Backups automáticos

O aplicativo copia o banco para `dados/backups/` ao iniciar (antes de qualquer atualização do banco) e uma vez por dia enquanto ficar aberto. São mantidas as 10 últimas cópias de início e as 30 últimas diárias. Para restaurar, feche o aplicativo, copie um arquivo de `dados/backups/` para `dados/pedidos.sqlite3` (apagando os arquivos `-wal` e `-shm`, se existirem) e abra o aplicativo de novo. Para proteger contra falha do disco, copie de vez em quando a pasta `dados/backups/` para um pen drive ou nuvem.

O servidor aceita conexões somente do próprio computador (e só com o endereço `127.0.0.1` ou `localhost`). A sincronização é iniciada pelo aplicativo e consulta a API online; não exponha a porta local na internet.

## Recursos

- Cadastro manual de pedidos, cliente, produto, pagamento, entrega e rastreio.
- Abas por status, busca e paginação.
- Criação e remoção de status personalizados; um status não pode ser removido enquanto houver pedidos usando-o.
- Detalhes do pedido, atualização do status e rastreio, com histórico.
- Alteração em lote, exclusão e impressão da lista.
- Impressão padrão ou personalizada de pedido, etiqueta, declaração de conteúdo e lista de separação individual.
- Relatório consolidado de separação dos pedidos selecionados, agrupado por produto e quantidade.
- Banco local separado do site público.
- Backup automático do banco (ao iniciar e uma vez por dia).
- Sincronização automática a cada 30 segundos, em segundo plano, enquanto a janela preta do aplicativo estiver aberta (não precisa do navegador aberto), quando o banco hospedado e o token estiverem configurados.
- Mudanças feitas manualmente (status, rastreio, observações) não são desfeitas pela sincronização; o endereço do site fica separado das suas observações. Um pedido do site excluído aqui não volta a ser importado.

## Configurar pedidos do site

O checkout público usa as funções da Vercel. Os pedidos são primeiro salvos no Supabase; o aplicativo local consulta a API protegida e importa novos pedidos e mudanças de pagamento. Se o computador estiver desligado, os pedidos ficam no banco online para serem importados quando o aplicativo voltar a funcionar.

1. Crie um projeto Supabase. Abra o **SQL Editor**, escolha **New query**, cole o conteúdo de `supabase/schema.sql` deste repositório e clique em **Run**.
2. Na Vercel, em **Settings → Environment Variables**, configure:
   - `SUPABASE_URL`: URL HTTPS do projeto Supabase, disponível no botão **Connect** do projeto.
   - `SUPABASE_SECRET_KEY`: chave `sb_secret_...` da seção **Project Settings → API Keys → Secret keys**. Se não existir, crie uma. Não use a publishable key. Projetos antigos também podem usar `SUPABASE_SERVICE_ROLE_KEY`. Mantenha a chave somente nas variáveis da Vercel; nunca a coloque nos arquivos públicos do site.
   - `ORDER_SYNC_TOKEN`: segredo aleatório com pelo menos 32 caracteres. Para gerar no Windows com Python: `python -c "import secrets; print(secrets.token_urlsafe(32))"`.
   - `MERCADOPAGO_WEBHOOK_SECRET`: segredo da assinatura de Webhooks gerado no painel do Mercado Pago.
3. No painel do Mercado Pago, configure o evento **Payments** para `https://SEU-DOMINIO/api/mercadopago-webhook`. A rota consulta o pagamento na API do Mercado Pago antes de atualizar o status.
4. Faça um novo deploy na Vercel depois de salvar as variáveis.
5. Inicie o aplicativo uma vez para criar a pasta `gestao-pedidos/dados`. Dentro dela, crie `sincronizacao.json` com a URL do seu projeto e o mesmo token:

   ```json
   {
     "api_url": "https://SEU-DOMINIO/api/orders-sync",
     "token": "COLE_O_MESMO_TOKEN_AQUI"
   }
   ```

6. Feche e inicie o aplicativo novamente. O indicador no topo mostrará se a sincronização está ativa; em caso de problema ele diferencia "Sem conexão online" de "Erro na sincronização" e mostra o motivo ao passar o mouse. Pedidos com dados inválidos são pulados e registrados na janela preta, sem travar os demais. Faça um pedido de teste no Mercado Pago e confirme que ele aparece primeiro como aguardando pagamento; após aprovar o pagamento de teste, o status deve mudar para pago.

O token em `sincronizacao.json` dá acesso aos dados dos pedidos. Não compartilhe esse arquivo nem o envie ao GitHub. O painel importa pedidos pagos pelo checkout Mercado Pago; pedidos enviados apenas pelo WhatsApp ainda precisam ser registrados manualmente. O CPF não é armazenado no banco da loja.