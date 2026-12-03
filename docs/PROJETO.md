# Projeto Carteira DePix: o que existe e o que foi feito

Este documento explica o projeto inteiro em linguagem direta: o que ele é, o que já existe, como cada parte funciona, tudo o que foi feito até aqui e o que ainda falta. Para detalhes técnicos (tabelas, rotas, variáveis, decisões de arquitetura), o documento de referência é [DOCUMENTACAO.md](DOCUMENTACAO.md). O contrato da API está em [openapi.yaml](openapi.yaml).

Situação em 3/12/2026: **código pronto e testado, ainda não implantado e nunca usado com dinheiro real.**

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
- **Pessoa física:** deposita reais por Pix e recebe DePix, guarda, envia, recebe e saca de volta para uma chave Pix.
- **Comerciante:** cobra clientes por Pix e recebe DePix na própria conta do Pix2DePix, com divisão automática (split), saques e um ambiente de teste.
- **Equipe interna:** painel para acompanhar operações, conciliar, bloquear contas e ver os números do Pix2DePix.

**Princípio central:** o sistema é **não custodial**. As chaves de cada carteira ficam só no aparelho do usuário, e o servidor nunca guarda saldo de ninguém. O único dinheiro do operador é uma pequena reserva de L-BTC para pagar a taxa da rede nos saques.

**Em números:**

| Item | Quantidade |
|---|---|
| Módulos da API | 29 arquivos (cerca de 2.400 linhas) |
| Telas e bibliotecas da carteira | 13 arquivos (cerca de 1.600 linhas) |
| Migrações do banco | 6 |
| Operações da API documentadas | 43, em 39 caminhos |
| Requisitos funcionais | 19 (RF-01 a RF-19) |
| Decisões de arquitetura registradas | 22 (ADR-01 a ADR-22) |
| Testes automatizados | 168 na API e 26 na carteira, todos passando |

**Stack:** API em NestJS (Node 26, TypeScript) com PostgreSQL 17; carteira em Next.js 16 exportado como site estático, com a biblioteca LWK (Liquid Wallet Kit) da Blockstream; implantação com Docker e nginx; CI no GitHub Actions.

**Repositório:** https://github.com/Oh-painhoDev/depix. As correções da revisão estão no branch `fix/robustez-e-demo`, ainda não juntado ao `main`.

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
  W -->|saldo e transmissão| E[Rede Liquid via Esplora]
  A --> D[(PostgreSQL)]
  A -->|Pix da pessoa física| X[DePix App]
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

### 2.2 Comerciante

1. **Conecta a conta Pix2DePix:** cola a chave de API e o segredo do webhook, primeiro do sandbox (teste) e depois de produção. A chave é conferida no provedor e guardada cifrada.
2. **Cobra:** cria a cobrança (com split opcional), mostra o QR ao cliente, o cliente paga.
3. **Aguarda a liberação:** o Pix2DePix segura o valor por cerca de 24 h (antifraude). Só quando a cobrança fica **Liberada** o produto deve ser entregue.
4. **Saca:** cota, confirma e a carteira envia o valor exato ao endereço do saque, com a taxa da rede paga pelo operador.
5. **Tem um guia completo na própria tela**, com passo a passo do sandbox à produção.

### 2.3 Equipe interna

O painel em `/painel` tem duas abas:
- **Pix pessoa física:** operações, trilha de cada uma, conciliação manual, bloqueio e liberação de contas.
- **Pix2DePix:** totais por ambiente (recebido, aguardando, liberado, taxas, saques, splits, falhas), gráfico de 30 dias, tabela de cobranças com filtros, eventos de webhook com reprocessamento e achados da reconciliação.

O acesso é por token de operador, com três papéis: suporte (consulta), operador (ações) e auditor (trilha completa).

---

## 3. O que cada público consegue fazer

| Função | Pessoa física | Comerciante | Equipe |
|---|---|---|---|
| Criar e restaurar carteira | Sim | Sim (a mesma carteira) | |
| Depositar por Pix | Sim (DePix App) | Cobrar clientes (Pix2DePix) | |
| Sacar para Pix | Sim | Sim, por valor do Pix ou de DePix | |
| Taxa da rede paga pelo operador | Sim | Sim, em produção | |
| Enviar e receber DePix | Sim | Sim | |
| Split entre endereços | | Sim, 2 a 10 destinos | |
| Ambiente de teste | | Sim (sandbox) | Filtro por ambiente |
| Histórico | Sim | Sim, por ambiente | Tabelas com filtros |
| Guia na tela | | Sim | |
| Conciliar, bloquear, auditar | | | Sim |
| Reprocessar avisos do Pix2DePix | | | Sim (papel operador) |

---

## 4. Integrações externas

| Integração | Para quê | Situação |
|---|---|---|
| **DePix App** (`api.depixapp.com`) | Depósito e saque Pix da pessoa física | Implementado e testado contra simulador. Falta chave `sk_live_` e autorização para atender clientes |
| **Pix2DePix** (`apiv2.pix2depix.com`) | Cobranças, split e saques do comerciante | Implementado e testado contra simulador. Verificador do sandbox real pronto (`npm run p2d:sandbox`); falta a chave |
| **Rede Liquid** via **LWK** | Carteira: endereços, saldo, montagem e assinatura de transações | Implementado; assinatura conferida offline com transações reais da rede principal |
| **Esplora** (Blockstream, público) | Saldo, histórico e transmissão; acompanhamento de confirmações | Implementado; sujeito a limite de uso (ver [seção 11](#11-revisão-problemas-conhecidos)) |
| **DePix** (ativo `02f22f…5189`, 8 casas) | O dinheiro em si | Identificador conferido no registro público de ativos da Liquid |

**Por que dois provedores Pix?** O DePix App permite informar, a cada depósito, o endereço da carteira do usuário, então serve à pessoa física sem custódia. O Pix2DePix entrega o DePix no endereço da conta do comerciante, por isso só é usado com a conta **do próprio comerciante**. Usar uma conta do operador para todos faria o sistema guardar dinheiro de terceiros.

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
| `depixapp.ts`, `provider.ts` | Cliente do DePix App e verificação dos avisos dele |
| `webhooks.ts` | Recebe os avisos do DePix App |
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

Nenhuma migração apaga dados de usuários.

### 5.4 Carteira e painel (`apps/web`)

| Arquivo | O que faz |
|---|---|
| `app/page.tsx` | Todas as telas da carteira |
| `app/painel/page.tsx` | Painel interno |
| `components/merchant.tsx` | Área do comerciante |
| `components/merchant-guide.tsx` | Guia do comerciante na tela |
| `components/admin-p2d.tsx` | Aba Pix2DePix do painel |
| `components/ui.tsx` | Envio assinado com proteção contra pagar duas vezes; copiar e QR |
| `lib/wallet.ts` | Carteira LWK: endereços, saldo, sincronização com tempo limite e espera, montagem e assinatura |
| `lib/vault.ts`, `lib/auth.ts` | Cofre das 12 palavras e chave de login |
| `lib/api.ts`, `lib/money.ts` | Chamadas à API e valores sem ponto flutuante |
| `scripts/csp.mjs` | Gera a política de segurança de conteúdo do nginx |

### 5.5 Testes

| Arquivo | Cobre |
|---|---|
| `apps/api/test/api.test.ts` | Pessoa física de ponta a ponta |
| `apps/api/test/domain.test.ts` | Validações, cifragem, estados, configuração |
| `apps/api/test/depixapp.test.ts` | Contrato com o DePix App |
| `apps/api/test/sponsor.test.ts` | Taxa da rede paga pelo operador e tentativas de fraude |
| `apps/api/test/merchant.test.ts` | Os 23 cenários do Pix2DePix |
| `apps/api/test/ratelimit.test.ts`, `esplora.test.ts` | Avisos fora do limite por IP; Esplora com 429, tempo limite e espera crescente |
| `apps/api/test/fake-*.ts`, `liquid.ts` | Simuladores usados nos testes e na demo local (`apps/api/demo/main.ts`) |
| `apps/web/test/*.test.ts` | Cofre, login, valores, assinatura de transações, sincronização com 429 e endereço fixo do comerciante |

---

## 6. Segurança e privacidade

- **Chaves dos usuários:** nunca saem do aparelho. O cofre usa PBKDF2 com 600.000 iterações e AES-256-GCM.
- **Login:** chave Ed25519 derivada das palavras; desafio de uso único; sessão de 1 h.
- **Dados pessoais:** CPF e chave Pix da pessoa física cifrados no banco; CPF do pagador do comerciante **não é guardado**, só a versão mascarada do provedor; nada disso vai para os logs.
- **Credenciais do comerciante:** chave e segredo do Pix2DePix cifrados e nunca devolvidos pela API.
- **Dinheiro:** nenhuma cobrança ou saque é duplicado por clique repetido ou queda de conexão; um saque nunca é pago duas vezes, nem de outro aparelho.
- **Taxa da rede:** a API só assina a parte dela depois de conferir que a transação gasta apenas a moeda reservada, devolve o troco e paga o saque certo; há teto por saque e por dia.
- **Avisos dos provedores:** assinatura conferida em tempo constante, prazo de 5 minutos, deduplicação; a situação sempre é confirmada consultando o provedor.
- **Liberação:** `paid_pending_settlement` nunca conta como dinheiro liberado; a liberação só vale com valor, ambiente e identificador conferidos.
- **Auditoria:** a trilha não pode ser alterada nem apagada pelo banco.
- **Site:** política de conteúdo restrita, só scripts próprios, sem terceiros.

Riscos que continuam abertos estão na [seção 11](#11-revisão-problemas-conhecidos).

---

## 7. O que foi feito: linha do tempo

Todas as etapas ocorreram entre 2 e 3/12/2026.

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
| Carteira e DePix App só em produção; sandbox apenas na área do comerciante | Decisão do responsável, com o sandbox pedido depois para o Pix2DePix |
| Uma documentação de referência única | Evita documentos divergentes |

A lista completa, com alternativas e riscos aceitos, está na [seção 19 da referência](DOCUMENTACAO.md#19-decisões-de-arquitetura-adrs).

---

## 9. Qualidade: testes e verificações

**Automatizados (última execução em 3/12/2026):** 168 testes na API e 26 na carteira, todos passando; nenhuma vulnerabilidade conhecida nas dependências; os dois builds compilam.

**Como os testes funcionam sem rede:** as transações Liquid são montadas e assinadas offline a partir de transações inventadas; um servidor Esplora local responde com um cabeçalho de bloco real; DePix App e Pix2DePix são imitados por simuladores que seguem a documentação deles. Os simuladores existem só nos testes.

**Conferido na tela:** criação de carteira, login, depósito, endereço de recebimento, área do comerciante (sandbox, cobrança simples e com split, pagamento e liberação simulados, saque até "Pago"), guia na tela do celular e painel com totais, gráfico e tabelas. Na demo com o Esplora respondendo 429: a carteira mostra o erro, espera o `Retry-After`, para após 5 falhas com "Tentar de novo" e não entra em laço. Endereço do comerciante copiado na conta e no guia.

**Ainda não verificado:**
- chamadas às APIs reais do DePix App e do Pix2DePix, inclusive o sandbox real;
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

Riscos aceitos, já registrados: painel sem MFA e no mesmo domínio da carteira; saldo do operador visível na rede; dependência de bibliotecas em versão 0.x; o servidor Esplora vê os endereços dos usuários.

---

## 12. O que falta e próximos passos

**Do código:**
1. Juntar o branch `fix/robustez-e-demo` ao `main`, depois de conferir o CI.
2. MFA e domínio separado para o painel: depende de decisão de escopo do responsável.

**Do responsável:**

| Item | Para quê |
|---|---|
| Parecer jurídico (BACEN, KYC/PLD, LGPD) | Abrir ao público |
| Autorização escrita do DePix App para atender clientes | Pessoa física |
| Chave `sk_live_` e Webhook Secret do DePix App | Pessoa física |
| Chaves `p2d_test_` e `p2d_live_` com os segredos | Área do comerciante |
| 12 palavras do operador e L-BTC no endereço dele | Taxa da rede dos saques |
| Dois domínios com HTTPS e acesso à VPS | Implantação |
| Servidor Esplora próprio (recomendado) | Estabilidade e privacidade |

**Ordem recomendada:**
1. Conferir o CI do branch e juntá-lo ao `main`.
2. Subir um Esplora próprio e apontar `ESPLORA_URL` e `NEXT_PUBLIC_ESPLORA_URL` para ele.
3. Rodar o verificador com a chave de sandbox.
4. Implantar na VPS.
5. Fazer um depósito, uma cobrança e um saque reais de valor mínimo.
6. Só então abrir ao público, com o parecer jurídico em mãos.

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
