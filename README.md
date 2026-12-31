# Lista de Compras (Compra & Despensa)

App web (PWA) de lista de compras + despensa, **online e em tempo real**, usado
pelo casal no dia a dia. Fluxo: Lista → Carrinho → Checkout → Despensa, com
histórico de preços por produto/mercado, mínimo de estoque ("Repor"), scanner
de recibo opcional via Gemini com chave própria (BYOK, salva só no aparelho) e
backup/restauração em JSON.

## Relação com o Entry in my Pantry

São apps irmãos, desmembrados oficialmente em 23/12/2026: esta Lista é a
versão **online** (Firestore, tempo real, uso do casal); o
[Entry in my Pantry](https://github.com/tiagoodm85-lab/Entry-in-my-Pantry) é a
versão **offline** (IndexedDB), rumo à comercialização. Correções equivalentes
são avaliadas nos dois, mas os códigos divergem — não copie arquivos de um
para o outro sem adaptar.

## ⚠️ Gate do Firestore (produção)

Os dados reais do casal vivem no Firestore ligado em `firebase.js`
(coleções `produtos`, `lista_atual`, `mercados`, `estoque`).

- **Nunca** desconectar, reconfigurar ou trocar o projeto/coleções sem
  validação explícita do Tiago e migração de dados planejada.
- O service worker (`sw.js`) só intercepta arquivos do próprio app
  (mesma origem); tráfego do Firestore nunca é interceptado.
- A cada alteração no app, subir a versão do cache em `sw.js`
  (`lista-de-compras-vN`) para os aparelhos receberem a atualização sozinhos.
- Restauração de backup no modo "Substituir" apaga as coleções antes de
  aplicar o arquivo — o payload é validado por inteiro antes de qualquer
  exclusão; não remova essa validação.

## Estrutura

- `index.html` — telas Lista/Despensa e modais (compra, checkout, renomear)
- `script.js` — controlador principal e listeners em tempo real
- `firebase.js` — inicialização do Firestore (não mexer sem o gate acima)
- `backup-restore.js` — export/import JSON (mesclar ou substituir)
- `scanner-camera.js` — scanner de recibo BYOK (Gemini Vision)
- `style.css`, `sw.js` — estilos e service worker versionado

Interface somente em português brasileiro (app do casal, sem i18n por desenho).
