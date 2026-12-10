# Projeto Carteira DePix: o que existe e o que foi feito

Este documento explica o projeto inteiro em linguagem direta: o que ele é, o que já existe, como cada parte funciona, tudo o que foi feito até aqui e o que ainda falta. Para detalhes técnicos (tabelas, rotas, variáveis, decisões de arquitetura), o documento de referência é [DOCUMENTACAO.md](DOCUMENTACAO.md). O contrato da API está em [openapi.yaml](openapi.yaml).

Situação em 4/12/2026: **código pronto e testado, ainda não implantado e nunca usado com dinheiro real.**

## Sumário

1. [Resumo em uma página](#1-resumo-em-uma-página)
2. [Como o sistema funciona](#2-como-o-sistema-funciona)
3. [O que cada público consegue fazer](#3-o-que-cada-público-consegue-fazer)
4. [Integrações externas](#4-integrações-externas)
5. [Inventário: o que existe no repositório](#5-inventário-o-que-existe-no-repositório)
6. [Segurança e privacidade](#6-segurança-e-privacidade)
7. [O que foi feito: linha do tempo](#7-o-que-foi-feito-linha-do-tempo)
8. [Decisões importantes e por quê](#8-decisões-importantes-e-por-quê)
9. [Qualidade: testes e verificações](#9-qualidade-testes-e-verificações)
10. [Como rodar, testar e implantar](#10-como-rodar-testar-e-implantar)
11. [Revisão: problemas conhecidos](#11-revisão-problemas-conhecidos)
12. [O que falta e próximos passos](#12-o-que-falta-e-próximos-passos)
13. [Onde encontrar cada detalhe](#13-onde-encontrar-cada-detalhe)

---

## 1. Resumo em uma página

**O que é:** uma carteira digital de **DePix**, um ativo da rede Liquid que vale R$ 1,00 por unidade. Funciona no navegador do celular ou do computador e pode ser instalada como aplicativo.

**Para quem:**
- **Pessoa física:** deposita reais por Pix e recebe DePix, guarda, envia, recebe e saca de volta para uma chave Pix. Vê as taxas antes de confirmar e pode usar um modo de teste (chave `sk_test_`), em que nada é pago.
- **Comerciante:** escolhe o provedor. Pela **DePix App**, com a própria chave: checkouts Pix ou DePix, links de pagamento, produtos e cobranças recorrentes com multa e juros. Pelo **Pix2DePix**, com a própria conta: cobranças com divisão automática (split) e saques. Os dois têm ambiente de teste e de produção.
- **Equipe interna:** painel para acompanhar operações, conciliar, bloquear contas, ver os números do Pix2DePix e cuidar da conta DePix App do operador (verificação, entregas de webhook e tickets de suporte).

**Princípio central:** o sistema é **não custodial**. As chaves de cada carteira ficam só no aparelho do usuário, e o servidor nunca guarda saldo de ninguém. O único dinheiro do operador é uma pequena reserva de L-BTC para pagar a taxa da rede nos saques.

**Em números:**

| Item | Quantidade |
|---|---|
| Módulos da API | 31 arquivos (cerca de 3.000 linhas) |
| Telas e bibliotecas da carteira | 15 arquivos (cerca de 2.100 linhas) |
| Migrações do banco | 8 |
| Operações da API documentadas | 75, em 66 caminhos |
| Requisitos funcionais | 23 (RF-01 a RF-23) |
| Decisões de arquitetura registradas | 27 (ADR-01 a ADR-27) |
| Testes automatizados | 247 na API e 46 na carteira, todos passando (9/12/2026, na VPS) |

**Stack:** API em NestJS (Node 26, TypeScript) com PostgreSQL 17; carteira em Next.js 16 exportado como site estático, com a biblioteca LWK (Liquid Wallet Kit); implantação com Docker e nginx; CI no GitHub Actions.

**Repositório:** https://github.com/Oh-painhoDev/depix. Tudo está no `main` desde 4/12/2026 (pull request #1, com o CI passando).

**Para ver funcionando sem chave nenhuma:** `npm ci` e `npm run demo` ([README](../README.md#demo-local)).

---

## 2. Como o sistema funciona

```mermaid
flowchart LR
  U[Pessoa física] --> W[Carteira no navegador<br/>chaves só no aparelho]
  M[Comerciante] --> W
  O[Equipe interna] --> PN[Painel /painel]
  W -->|HTTPS| A[API]
  PN -->|HTTPS| A
  W -->|saldo e transmissão, pelo próprio domínio| E[Rede Liquid via Esplora<br/>liquid.network]
  A --> D[(PostgreSQL)]
  A -->|Pix da pessoa física, painel<br/>e comerciante com chave dele| X[DePix App]
  A -->|Pix do comerciante, chave dele| Y[Pix2DePix]
  X -->|avisos assinados| A
  Y -->|avisos assinados| A
  A -->|taxa da rede e acompanhamento| E
```

### 2.1 Pessoa física

1. **Cria a carteira:** recebe 12 palavras, anota em papel e confirma. As palavras ficam cifradas no aparelho com uma senha.
2. **Entra sem senha no servidor:** a carteira prova quem é assinando um desafio com uma chave derivada das 12 palavras. Não existe e-mail nem senha guardados no servidor.
3. **Deposita:** informa o valor e o CPF; recebe um Pix copia e cola; paga no banco; o DePix App envia o DePix para a carteira.
4. **Saca:** informa valor, CPF e chave Pix; o DePix App devolve um endereço; a carteira assina a transação com o DePix e o operador assina a parte da taxa da rede; o Pix cai na chave.
5. **Envia e recebe DePix** diretamente pela rede Liquid.
6. **Vê o detalhe de cada operação:** taxas estimadas antes de confirmar, motivo da recusa quando o provedor recusa e o identificador da transação na rede quando o saque é concluído.

Com uma chave `sk_test_` no servidor, tudo isso roda no sandbox da DePix App: a carteira mostra uma faixa de teste, nada é pago e enviar DePix fica escondido.

### 2.2 Comerciante

Ao abrir a área do comerciante, ele escolhe **DePix App** ou **Pix2DePix**.

**Pela DePix App:**
1. **Conecta a chave:** cola a chave `sk_test_` ou `sk_live_` e o segredo do webhook do painel dele na DePix App. A chave é conferida e guardada cifrada.
2. **Cobra:** cria um checkout Pix (QR) ou DePix (endereço Liquid) e envia o link ao cliente. No sandbox, um botão simula o pagamento.
3. **Vende com links:** cadastra produtos com preço fixo e cobranças com vencimento, recorrência (semanal a anual), multa e juros; cada um tem um link de pagamento.
4. **Acompanha:** a situação do checkout é confirmada na DePix App; pagamentos que não batem com nenhum checkout ficam numa lista própria.

**Pelo Pix2DePix:**
1. **Conecta a conta Pix2DePix:** cola a chave de API e o segredo do webhook, primeiro do sandbox (teste) e depois de produção. A chave é conferida no provedor e guardada cifrada.
2. **Cobra:** cria a cobrança (com split opcional), mostra o QR ao cliente, o cliente paga.
3. **Aguarda a liberação:** o Pix2DePix segura o valor por cerca de 24 h (antifraude). Só quando a cobrança fica **Liberada** o produto deve ser entregue.
4. **Saca:** cota, confirma e a carteira envia o valor exato ao endereço do saque, com a taxa da rede paga pelo operador.
5. **Tem um guia completo na própria tela**, com passo a passo do sandbox à produção.

### 2.3 Equipe interna

O painel em `/painel` tem três abas:
- **Pix pessoa física:** operações, trilha de cada uma, conciliação manual, bloqueio e liberação de contas.
- **Pix2DePix:** totais por ambiente (recebido, aguardando, liberado, taxas, saques, splits, falhas), gráfico de 30 dias, tabela de cobranças com filtros, eventos de webhook com reprocessamento e achados da reconciliação.
- **DePix App:** a chave em uso (só o começo e o fim), se o modo bate com o da DePix App, a verificação da conta, as últimas entregas de webhook e os tickets de suporte (abrir, responder, anexar arquivo, fechar e avaliar).

O acesso é por token de operador, com três papéis: suporte (consulta), operador (ações) e auditor (trilha completa).

---

## 3. O que cada público consegue fazer

| Função | Pessoa física | Comerciante | Equipe |
|---|---|---|---|
| Criar e restaurar carteira | Sim | Sim (a mesma carteira) | |
| Depositar por Pix | Sim (DePix App) | Cobrar clientes (DePix App ou Pix2DePix) | |
| Sacar para Pix | Sim | Sim (Pix2DePix), por valor do Pix ou de DePix | |
| Taxa da rede paga pelo operador | Sim | Sim, em produção | |
| Enviar e receber DePix | Sim | Sim | |
| Split entre endereços | | Sim (Pix2DePix), 2 a 10 destinos | |
| Links de pagamento, produtos e cobranças recorrentes | | Sim (DePix App) | |
| Ambiente de teste | Sim (chave `sk_test_`) | Sim (sandbox nos dois provedores) | Filtro por ambiente |
| Ver taxas antes de confirmar | Sim | | |
| Tickets de suporte da DePix App | | | Sim |
| Histórico | Sim | Sim, por ambiente | Tabelas com filtros |
| Guia na tela | | Sim | |
| Conciliar, bloquear, auditar | | | Sim |
| Reprocessar avisos do Pix2DePix | | | Sim (papel operador) |

---

## 4. Integrações externas

| Integração | Para quê | Situação |
|---|---|---|
| **DePix App** (`api.depixapp.com`) | Depósito e saque Pix da pessoa física (produção e sandbox); checkouts, produtos e cobranças do comerciante com a chave dele; conta, verificação, logs de webhook e suporte no painel | Implementado e testado contra simulador. Falta chave `sk_live_` e autorização para atender clientes. As rotas `/api/agents/*` ficaram de fora. Em produção desde 9/12 sem a chave: depósito e saque Pix da pessoa física ficam desligados |
| **BrSwap** (`brswap.me`) | Conversão de DePiX e USDt em USDT de outras redes (Polygon, Ethereum, BNB Chain) pela API de parceiros | Implementado e testado contra uma BrSwap falsa. Falta a conta de parceiro com as chaves; o ID e as casas decimais do USDt na Liquid precisam ser conferidos antes de valor real |
| **PDV DePix** (`pdvdepix.app`) | Cobranças Pix do comerciante com a chave `at_` dele; o DePix vai para a carteira da loja cadastrada no painel deles | Implementado e testado contra uma PDV DePix falsa. Sem webhook, sem saques e sem sandbox (não existe na PDV DePix) |
| **Pix2DePix** (`apiv2.pix2depix.com`) | Cobranças, split e saques do comerciante | Implementado e testado contra simulador. Verificador do sandbox real pronto (`npm run p2d:sandbox`); falta a chave |
| **Rede Liquid** via **LWK** | Carteira: endereços, saldo, montagem e assinatura de transações | Implementado; assinatura conferida offline com transações reais da rede principal |
| **Esplora** (`liquid.network`, público) | Saldo, histórico e transmissão; acompanhamento de confirmações. A carteira chega a ele pelo próprio domínio (`/esplora/`) | Implementado; sujeito a limite de uso, dividido por todos os visitantes porque as consultas saem do servidor (ver [seção 11](#11-revisão-problemas-conhecidos)) |
| **DePix** (ativo `02f22f…5189`, 8 casas) | O dinheiro em si | Identificador conferido no registro público de ativos da Liquid |

**Por que dois provedores Pix?** O DePix App permite informar, a cada depósito, o endereço da carteira do usuário, então serve à pessoa física sem custódia. O Pix2DePix entrega o DePix no endereço da conta do comerciante, por isso só é usado com a conta **do próprio comerciante**. Usar uma conta do operador para todos faria o sistema guardar dinheiro de terceiros. Pelo mesmo motivo, o comerciante que cobra pela DePix App usa a **chave dele**, nunca a do operador.

**Limite da DePix App:** 2 depósitos por minuto por chave. Como todas as pessoas físicas usam a chave do operador, esse limite vale para todas juntas; acima dele a carteira recebe "tente de novo em N segundos" (ver [seção 11](#11-revisão-problemas-conhecidos)).

---

## 5. Inventário: o que existe no repositório

### 5.1 Raiz

| Arquivo | Para quê |
|---|---|
| `README.md` | Porta de entrada; aponta para a documentação e explica a demo local |
| `scripts/demo.mjs` | `npm run demo`: compila e sobe tudo localmente com simuladores e banco embutido |
| `CLAUDE.md` | Regras de trabalho do assistente no projeto |
| `package.json`, `package-lock.json` | Monorepo com dois pacotes: `@depix/api` e `@depix/web` |
| `docker-compose.yml` | Banco, API e carteira para produção; Esplora, Pix2DePix e limites configuráveis |
| `.github/workflows/ci.yml` | CI: instala, audita dependências, roda testes e build; monta as imagens Docker |
| `.gitignore`, `.gitattributes`, `.dockerignore` | O que fica fora do git e das imagens; quebras de linha no padrão Linux |

### 5.2 API (`apps/api/src`)

| Arquivo | O que faz |
|---|---|
| `main.ts`, `app.ts` | Inicia a API, monta módulos, CORS, limite por IP e tratamento de erros |
| `config.ts` | Lê e valida as variáveis de ambiente; recusa iniciar com configuração inválida |
| `auth.ts` | Desafio, sessão de 1 h e proteção das rotas do usuário |
| `operations.ts` | Depósito, saque e histórico da pessoa física; limites e idempotência |
| `depixapp.ts`, `provider.ts` | Cliente do DePix App (erros, `Retry-After`, nova tentativa em `idempotency_in_flight`) e verificação dos avisos dele |
| `brswap.ts`, `brswap-routes.ts` | Conversão pela BrSwap: cliente da API de parceiros, verificação do webhook, rotas `/v1/brswap` e `/v1/webhooks/brswap` |
| `pdvdepix.ts`, `pdv-merchant.ts` | Área do comerciante pela PDV DePix: chave cifrada, matrícula e cobranças Pix |
| `webhooks.ts` | Recebe os avisos do DePix App, sem processar o mesmo aviso duas vezes |
| `admin-depixapp.ts` | Aba DePix App do painel: conta, verificação, logs de webhook e tickets |
| `merchant-depix.ts` | Comerciante pela DePix App: chave dele, checkouts, produtos, cobranças e avisos |
| `reconciler.ts` | Conciliação periódica, a cada 60 s |
| `sponsor.ts`, `liquid-tx.ts` | Taxa da rede paga pelo operador: reserva de moeda, conferência e co-assinatura |
| `merchant.ts` | Área do comerciante: credenciais por ambiente, cobranças, split, saques, liquidação, reconciliação |
| `pix2depix.ts` | Cliente do Pix2DePix: tempo limite, novas tentativas, ritmo por chave, logs sem dados pessoais |
| `p2d-events.ts` | Avisos do Pix2DePix: assinatura, registro, fila e reprocessamento |
| `p2d-status.ts` | Regras de transição de cobranças e saques |
| `liquid-chain.ts` | Acompanha transações na rede até 2 confirmações |
| `esplora.ts` | Porta única para o Esplora: tempo limite, espera pelo `Retry-After` e espera crescente em falhas |
| `admin.ts`, `admin-p2d.ts` | Painel: operações, contas, auditoria e números do Pix2DePix |
| `operators.ts`, `create-operator.ts` | Criação de tokens de operador |
| `crypto.ts` | Cifragem AES-256-GCM, HMAC, hash e verificação Ed25519 |
| `validation.ts`, `status.ts`, `http.ts`, `db.ts`, `migrate.ts`, `tokens.ts` | Validações, estados, erros padronizados, transações, migrações |
| `p2d-sandbox-check.ts` | Verificador do fluxo completo contra o sandbox real do Pix2DePix |

### 5.3 Banco (`apps/api/migrations`)

| Migração | O que criou |
|---|---|
| `001_init.sql` | Contas, sessões, operadores, operações e auditoria que não pode ser alterada |
| `002_withdrawal_fee.sql` | Taxa do provedor no saque da pessoa física |
| `003_drop_simulator.sql` | Remoção do simulador da fase de teste |
| `004_fee_sponsor.sql` | Transação de cada saque e moedas do operador |
| `005_merchant.sql` | Comerciante, cobranças e saques |
| `006_pix2depix_complete.sql` | Ambientes, split, liquidações, eventos de webhook, transações Liquid, reconciliação |
| `007_depixapp_complete.sql` | Identificador da transação, motivos de recusa e marca de sandbox nas operações; registro dos avisos já processados |
| `008_depixapp_merchant.sql` | Comerciante pela DePix App: chaves cifradas, checkouts e pagamentos sem checkout |
| `009_brswap.sql` | Conversões pela BrSwap: ordens, estado e endereço de depósito |
| `010_pdvdepix_merchant.sql` | Comerciante pela PDV DePix: chave cifrada e espelho das cobranças |

Nenhuma migração apaga dados de usuários.

### 5.4 Carteira e painel (`apps/web`)

| Arquivo | O que faz |
|---|---|
| `app/page.tsx` | Todas as telas da carteira |
| `app/painel/page.tsx` | Painel interno |
| `components/merchant.tsx` | Área do comerciante pelo Pix2DePix |
| `components/converter.tsx` | Tela Converter: cotação, criação da conversão e envio do depósito |
| `components/merchant-pdv.tsx` | Área do comerciante PDV DePix: conexão, matrícula e cobranças Pix |
| `components/merchant-depix.tsx` | Área do comerciante pela DePix App: checkouts, produtos, cobranças e conta |
| `components/merchant-guide.tsx` | Guia do comerciante na tela |
| `components/admin-p2d.tsx` | Aba Pix2DePix do painel |
| `components/admin-depixapp.tsx` | Aba DePix App do painel |
| `components/ui.tsx` | Envio assinado com proteção contra pagar duas vezes; copiar e QR |
| `lib/wallet.ts` | Carteira LWK: endereços, saldo, sincronização com tempo limite e espera, montagem e assinatura |
| `lib/vault.ts`, `lib/auth.ts` | Cofre das 12 palavras e chave de login |
| `lib/api.ts`, `lib/money.ts` | Chamadas à API e valores sem ponto flutuante |
| `scripts/csp.mjs` | Gera a política de segurança de conteúdo e o repasse `/esplora/` do nginx |

### 5.5 Testes

| Arquivo | Cobre |
|---|---|
| `apps/api/test/api.test.ts` | Pessoa física de ponta a ponta |
| `apps/api/test/domain.test.ts` | Validações, cifragem, estados, configuração |
| `apps/api/test/depixapp.test.ts` | Contrato com o DePix App, erros 409/429/503 e avisos repetidos |
| `apps/api/test/sandbox.test.ts` | Pessoa física com chave `sk_test_` |
| `apps/api/test/brswap.test.ts`, `brswap-routes.test.ts` | Cliente da BrSwap, assinatura do webhook e rotas da conversão (14 testes) |
| `apps/api/test/pdvdepix.test.ts`, `pdv-merchant.test.ts` | Cliente e rotas da PDV DePix (10 testes) |
| `apps/web/test/convert.test.ts` | Conversão exata de valores decimais em unidades base |
| `apps/api/test/admin-depixapp.test.ts` | Aba DePix App do painel |
| `apps/api/test/merchant-depix.test.ts` | Comerciante pela DePix App |
| `apps/api/test/sponsor.test.ts` | Taxa da rede paga pelo operador e tentativas de fraude |
| `apps/api/test/merchant.test.ts` | Os 23 cenários do Pix2DePix |
| `apps/api/test/ratelimit.test.ts`, `esplora.test.ts` | Avisos fora do limite por IP; Esplora com 429, tempo limite e espera crescente |
| `apps/api/test/fake-*.ts`, `liquid.ts` | Simuladores usados nos testes e na demo local (`apps/api/demo/main.ts`) |
| `apps/web/test/*.test.ts` | Cofre, login, valores, assinatura de transações, sincronização com 429, Esplora no próprio domínio, `nginx.conf` gerado e endereço fixo do comerciante |

---

## 6. Segurança e privacidade

- **Chaves dos usuários:** nunca saem do aparelho. O cofre usa PBKDF2 com 600.000 iterações e AES-256-GCM.
- **Login:** chave Ed25519 derivada das palavras; desafio de uso único; sessão de 1 h.
- **Dados pessoais:** CPF e chave Pix da pessoa física cifrados no banco; CPF do pagador do comerciante **não é guardado**, só a versão mascarada do provedor; nada disso vai para os logs.
- **Credenciais do comerciante:** chaves e segredos do Pix2DePix e da DePix App cifrados e nunca devolvidos pela API.
- **Painel:** mostra só o começo e o fim da chave da DePix App; mensagens de erro da DePix App não são repassadas (podem conter dados pessoais); anexos de tickets vão direto ao suporte e não ficam guardados.
- **Dinheiro:** nenhuma cobrança ou saque é duplicado por clique repetido ou queda de conexão; um saque nunca é pago duas vezes, nem de outro aparelho.
- **Taxa da rede:** a API só assina a parte dela depois de conferir que a transação gasta apenas a moeda reservada, devolve o troco e paga o saque certo; há teto por saque e por dia.
- **Avisos dos provedores:** assinatura conferida em tempo constante, prazo de 5 minutos, deduplicação; a situação sempre é confirmada consultando o provedor.
- **Liberação:** `paid_pending_settlement` nunca conta como dinheiro liberado; a liberação só vale com valor, ambiente e identificador conferidos.
- **Auditoria:** a trilha não pode ser alterada nem apagada pelo banco.
- **Site:** política de conteúdo restrita, só scripts próprios, sem terceiros.

Riscos que continuam abertos estão na [seção 11](#11-revisão-problemas-conhecidos).

---

## 7. O que foi feito: linha do tempo

Todas as etapas ocorreram entre 2 e 4/12/2026.

| # | Etapa | O que foi entregue |
|---|---|---|
| 1 | **Descoberta** | Escolha do cenário (stablecoin DePix na Liquid, produto para pessoa física). Pesquisa da API do DePix e das regras do BACEN para prestadores de ativos virtuais |
| 2 | **Requisitos e arquitetura** | Visão, escopo, requisitos, ameaças, modelo de dados, contrato da API e decisões registradas |
| 3 | **MVP em teste** | API, carteira e painel na rede de teste da Liquid, com Pix simulado; conferência na tela; correção de um vazamento do token do painel na URL |
| 4 | **DePix App** | Integração com o provedor da pessoa física; taxa do provedor como saída explícita da transação |
| 5 | **Só produção** | Remoção do simulador; rede principal, DePix real, HTTPS obrigatório; proteção contra pagar o saque duas vezes |
| 6 | **Taxa da rede paga pelo operador** | Quem só tem DePix consegue sacar; transação assinada por duas partes, com conferências contra fraude |
| 7 | **Documentação única** | `DOCUMENTACAO.md` com tudo, atualizada a cada mudança |
| 8 | **Área do comerciante** | Primeira integração com o Pix2DePix, na conta do próprio comerciante |
| 9 | **GitHub** | Repositório público com o primeiro commit, sem segredos e com quebras de linha no padrão Linux |
| 10 | **Pix2DePix completo** | Sandbox e produção, split, saque por DePix, máquina de estados, fila de avisos, reconciliação, acompanhamento na Liquid, painel e verificador do sandbox real |
| 11 | **Guia na tela** | Guia completo do comerciante na conexão e na conta |
| 12 | **Execução e revisão** | Sistema rodado de ponta a ponta localmente; revisão geral com 6 problemas encontrados |
| 13 | **Correções da revisão** | Os 6 problemas resolvidos e testados, `npm run demo` conferido em clone limpo, CI com imagens Docker; enviado ao GitHub em branch próprio |
| 14 | **DePix App completo** (4/12) | Tudo da documentação da DePix App, menos `/api/agents/*`: sandbox `sk_test_` para pessoa física, taxas na tela, motivos de recusa, txid do saque, erros 409/429/503 com `Retry-After`, avisos sem repetição; aba DePix App no painel; comerciante pela DePix App com checkouts, produtos e cobranças recorrentes; simulador na demo. Juntado ao `main` pelo pull request #1, com o CI passando |
| 15 | **Conversão pela BrSwap** (9/12) | Cliente da API de parceiros, rotas e webhook assinado, tabela de conversões (migração 009), envio de USDt Liquid e tela Converter na carteira. Commit `48ccd3e` no branch `feat/demo-sandbox-depixapp` |
| 16 | **Comerciante PDV DePix** (9/12) | Conexão da chave `at_` de cada comerciante, matrícula da loja e cobranças Pix com status consultado na PDV DePix (migração 010) |
| 17 | **Produção sem a chave da DePix App** (9/12) | A API sobe sem `DEPIX_API_KEY` e `WEBHOOK_SECRET`: depósito e saque Pix da pessoa física desligados (503 e escondidos na carteira), o resto funciona. Trabalho passa a rodar na VPS (testes em containers isolados) |
| 18 | **Dois Esploras na carteira** (9/12) | O Esplora público da Blockstream respondeu 429 sem CORS em produção. A carteira passa a usar também o da `liquid.network`: se um falha, a mesma sincronização segue no outro, e o que falhou fica em pausa |
| 19 | **Sem Blockstream, Esplora pelo próprio domínio** (9/12) | A pedido do responsável, a carteira consulta `carteira.painhodev.app/esplora/` e o servidor repassa à `liquid.network`, com cache e limite por visitante; o navegador só fala com o domínio da carteira e a API. A API também passa a usar a `liquid.network`. Uma revisão adversarial no mesmo dia trocou a chave do limite por visitante pelo IP real (um cabeçalho inventado não conta mais) e acrescentou um teto geral |

Cada etapa também está registrada no histórico de [DOCUMENTACAO.md](DOCUMENTACAO.md#22-histórico-de-alterações).

---

## 8. Decisões importantes e por quê

| Decisão | Motivo |
|---|---|
| Carteira não custodial | Reduz o risco de invasão e o peso regulatório: o servidor não guarda dinheiro de ninguém |
| Login sem e-mail e sem senha no servidor | Nada para vazar; a identidade vem das 12 palavras |
| Taxa da rede paga pelo operador, dentro da transação do usuário | Quem tem só DePix consegue sacar, sem o operador custodiar nada |
| Pix2DePix só com a conta do próprio comerciante | Com uma conta única, o operador receberia o dinheiro de todos |
| Avisos dos provedores tratados só como aviso | Corpo de aviso pode ser forjado; a verdade vem da consulta ao provedor |
| Nunca reenviar sozinho ao DePix App após falha; no Pix2DePix, repetir com o mesmo identificador | O DePix App não garante criação única; o Pix2DePix garante |
| Fila de avisos dentro do próprio PostgreSQL | Sem serviço extra para manter |
| Pessoa física em produção (`sk_live_`) e também em sandbox (`sk_test_`), escolhido pela chave | Pedido do responsável em 4/12/2026; antes era só produção. No sandbox nada é pago e a carteira avisa |
| Comerciante pela DePix App com a chave dele | Mesma regra do Pix2DePix: o operador não recebe dinheiro de terceiros |
| Uma documentação de referência única | Evita documentos divergentes |

A lista completa, com alternativas e riscos aceitos, está na [seção 19 da referência](DOCUMENTACAO.md#19-decisões-de-arquitetura-adrs).

---

## 9. Qualidade: testes e verificações

**Automatizados (última execução em 9/12/2026):** 247 testes na API, em 15 arquivos, e 46 na carteira, todos passando. A suíte da API rodou na VPS, em container com PostgreSQL 17 descartável e isolado da produção. Nenhuma vulnerabilidade conhecida nas dependências (último `npm audit` em 4/12/2026); os dois builds compilam.

**Como os testes funcionam sem rede:** as transações Liquid são montadas e assinadas offline a partir de transações inventadas; um servidor Esplora local responde com um cabeçalho de bloco real; DePix App e Pix2DePix são imitados por simuladores que seguem a documentação deles. Os simuladores existem só nos testes.

**Conferido na tela:** criação de carteira, login, depósito, endereço de recebimento, área do comerciante (sandbox, cobrança simples e com split, pagamento e liberação simulados, saque até "Pago"), guia na tela do celular e painel com totais, gráfico e tabelas. Na demo com o Esplora respondendo 429: a carteira mostra o erro, espera o `Retry-After`, para após 5 falhas com "Tentar de novo" e não entra em laço. Endereço do comerciante copiado na conta e no guia. Em 4/12, com o simulador da DePix App: aba DePix App do painel (chave mascarada, verificação, ticket aberto e listado); comerciante pela DePix App (chave `sk_test_` conectada, checkout Pix de R$ 49,90 simulado até "Concluído", cobrança mensal de R$ 100 com multa e juros e link de pagamento).

**Ainda não verificado:**
- chamadas às APIs reais do DePix App e do Pix2DePix, inclusive os sandboxes reais;
- transmissão de transações na rede principal e um saque real de ponta a ponta;
- imagens Docker rodando nesta máquina (o Docker local está desligado; o CI monta as imagens);
- carga, teste de intrusão e acessibilidade.

---

## 10. Como rodar, testar e implantar

**Testes** (precisa de um PostgreSQL exclusivo, com `test` no nome do banco):

```powershell
$env:TEST_DATABASE_URL = 'postgres://USUARIO:SENHA@127.0.0.1:5432/depix_test'; npm test
```

**Verificar o sandbox real do Pix2DePix** (só aceita chave `p2d_test_`):

```powershell
$env:P2D_SANDBOX_KEY = 'p2d_test_SUA_CHAVE'; npm run p2d:sandbox
```

**Rodar localmente para ver as telas:** `npm ci` e `npm run demo`. Sobe carteira (porta 3000), API (3001), Esplora simulado (3002) e banco embutido, sem chave, Docker ou PostgreSQL. Detalhes e opções no [README](../README.md#demo-local).

**Implantar:** passo a passo na [seção 16 da referência](DOCUMENTACAO.md#16-implantação). Resumo: Docker, dois domínios com HTTPS, segredos gerados e guardados em cofre, `docker compose up -d --build`, webhooks cadastrados nos provedores, L-BTC no endereço do operador e um operador do painel criado.

---

## 11. Revisão: problemas conhecidos

Encontrados na revisão geral de 3/12/2026, com o sistema rodando, e **corrigidos no mesmo dia** (branch `fix/robustez-e-demo`).

| # | Problema | Correção | Como foi conferido |
|---|---|---|---|
| 1 | A sincronização da carteira não tinha tempo limite e insistia com o Esplora em 429 | Tempo limite, pausa pelo `Retry-After`, espera crescente com variação e no máximo 5 tentativas; depois, erro na tela e "Tentar de novo" | Teste com Esplora em 429 e demo na tela: 20 requisições ao todo, sem laço |
| 2 | O limite por IP valia para os avisos dos provedores | Rotas de webhook fora do limite; a assinatura continua obrigatória | Teste com 130 avisos de um IP e limite de 5: nenhum 429; outras rotas seguem limitadas |
| 3 | O comerciante não era orientado a cadastrar o endereço desta carteira como padrão no Pix2DePix | Endereço fixo da carteira com Copiar na conta e no guia, e o passo de cadastro nos guias de sandbox e produção | Teste do endereço fixo; Copiar conferido na tela |
| 4 | O Esplora próprio não era configurável no Docker | `ESPLORA_URL`, `NEXT_PUBLIC_ESPLORA_URL` e `P2D_*` no compose e no Dockerfile | `docker compose config`; build com Esplora de exemplo na CSP e no código; job de imagens no CI |
| 5 | A carteira do operador insistia com o Esplora em 429 | Toda consulta da API ao Esplora passa por um portão com tempo limite, `Retry-After` e espera crescente | 5 testes, inclusive o scan do operador parando no primeiro 429 |
| 6 | Não havia comando para rodar localmente | `npm run demo` com simuladores e PGlite | Clone limpo: `npm ci` e `npm run demo` sobem tudo |

Encontrados em 4/12/2026, durante a integração completa da DePix App:

| # | Problema | Situação |
|---|---|---|
| 7 | O CORS da API não liberava `PUT`, `PATCH` e `DELETE`; a carteira não conseguia trocar o ambiente nem editar produtos | Corrigido (métodos liberados) e conferido na tela |
| 8 | A DePix App aceita 2 depósitos por minuto por chave; todas as pessoas físicas dividem a chave do operador | Aberto: a carteira mostra "tente de novo em N segundos". Pedir aumento à DePix App antes de abrir ao público |
| 9 | Na máquina de desenvolvimento, outro programa ocupa `localhost:3000` em IPv6 | Contornado na demo com `DEMO_WEB_ORIGIN=http://127.0.0.1:3000` |

Encontrados em 9/12/2026, na conversão pela BrSwap (ainda não conferidos com a BrSwap real):

| # | Problema | Situação |
|---|---|---|
| 10 | O ID do USDt na Liquid (`ce091c99…`) e as 8 casas decimais vêm da documentação da BrSwap, sem conferência num explorer | Aberto: conferir antes de qualquer envio real; a carteira usa esses valores para montar a transação |
| 11 | A documentação da BrSwap indica mínimos diferentes para DePiX para BTC (290 e 500) | Aberto: confirmar o valor com a BrSwap |
| 12 | A documentação da BrSwap não diz a tolerância de valor do depósito nem se a API aceita carteiras de terceiros | Aberto: perguntar à BrSwap |
| 13 | A especificação da PDV DePix não diz como o webhook é assinado nem o que o campo `depositAddress` faz | Aberto: pedir à PDV DePix. Até lá, status por consulta e DePix para a carteira da loja cadastrada no painel deles |
| 14 | A PDV DePix não tem sandbox: o primeiro teste da área do comerciante já é uma cobrança real | Aberto: testar com valor mínimo |
| 15 | Sem a chave `sk_live_` da DePix App, a pessoa física não deposita nem saca por Pix em produção | Aberto: quando houver a chave, basta colocá-la com o Webhook Secret no `.env` e reiniciar a API |
| 16 | Em produção, o Esplora da Blockstream respondia 429 sem CORS e a carteira não sincronizava | Corrigido: sem Blockstream; a carteira consulta `/esplora/` no próprio domínio e o servidor repassa à `liquid.network`. Como todos saem pelo IP do servidor, o limite de uso da `liquid.network` é dividido; um Esplora próprio resolve de vez |

Riscos aceitos, já registrados: painel sem MFA e no mesmo domínio da carteira; saldo do operador visível na rede; dependência de bibliotecas em versão 0.x; o Esplora (`liquid.network`) vê os endereços consultados, mas não o IP de quem usa, porque as consultas saem do servidor.

---

## 12. O que falta e próximos passos

**Do código:**
1. MFA e domínio separado para o painel: depende de decisão de escopo do responsável.

**Do responsável:**

| Item | Para quê |
|---|---|
| Parecer jurídico (BACEN, KYC/PLD, LGPD) | Abrir ao público |
| Autorização escrita do DePix App para atender clientes | Pessoa física |
| Conta de parceiro da BrSwap, com `X-API-Key` e `X-API-Secret` (variáveis `BRSWAP_API_KEY` e `BRSWAP_API_SECRET`, nunca no chat) | Conversão pela BrSwap |
| Chave `at_` da PDV DePix gerada no painel dela e colada só na tela da carteira, nunca no chat | Área do comerciante pela PDV DePix |
| Chave `sk_live_` e Webhook Secret do DePix App (e `sk_test_` para testar) | Pessoa física e painel |
| Pedido de aumento do limite de 2 depósitos por minuto | Pessoa física com muitos usuários |
| Chaves `p2d_test_` e `p2d_live_` com os segredos | Área do comerciante (Pix2DePix) |
| Chave `sk_test_`/`sk_live_` e segredo de um comerciante de teste | Área do comerciante (DePix App) |
| 12 palavras do operador e L-BTC no endereço dele | Taxa da rede dos saques |
| Dois domínios com HTTPS e acesso à VPS | Implantação |
| Servidor Esplora próprio (recomendado) | Estabilidade e privacidade |

**Ordem recomendada:**
1. Subir um Esplora próprio e apontar `ESPLORA_UPSTREAM` (carteira) e `ESPLORA_URL` (API) para ele.
2. Rodar o verificador com a chave de sandbox do Pix2DePix e a carteira com uma chave `sk_test_` da DePix App.
3. Implantar na VPS.
4. Fazer um depósito, uma cobrança e um saque reais de valor mínimo.
5. Só então abrir ao público, com o parecer jurídico em mãos.

---

## 13. Onde encontrar cada detalhe

| Assunto | Onde |
|---|---|
| Requisitos com critérios de aceite | [DOCUMENTACAO.md, seção 5](DOCUMENTACAO.md#5-requisitos) |
| Fluxos com diagramas | [seção 7](DOCUMENTACAO.md#7-fluxos) |
| Tabelas do banco | [seção 8](DOCUMENTACAO.md#8-modelo-de-dados) |
| Estados de cada operação | [seção 9](DOCUMENTACAO.md#9-estados-das-operações) |
| Rotas e códigos de erro | [seção 10](DOCUMENTACAO.md#10-api) e [openapi.yaml](openapi.yaml) |
| DePix App e Pix2DePix | [seção 11](DOCUMENTACAO.md#11-integrações-com-provedores) |
| Guias de sandbox, produção, webhooks e problemas | [seções 11.5 a 11.8](DOCUMENTACAO.md#115-guia-do-sandbox) |
| Taxa da rede paga pelo operador | [seção 12](DOCUMENTACAO.md#12-taxa-da-rede-paga-pelo-operador) |
| Variáveis de ambiente | [seção 15](DOCUMENTACAO.md#15-configuração) |
| Implantação e operação | [seções 16 e 17](DOCUMENTACAO.md#16-implantação) |
| Testes | [seção 18](DOCUMENTACAO.md#18-testes) |
| Conformidade | [seção 20](DOCUMENTACAO.md#20-conformidade) |
| Histórico de alterações | [seção 22](DOCUMENTACAO.md#22-histórico-de-alterações) |
