# Carteira DePix: documentação completa

> **Documento vivo.** Toda mudança no código atualiza este arquivo na mesma entrega, incluindo o [histórico de alterações](#22-histórico-de-alterações). Última atualização: 2/12/2026.

**Estado atual:** código pronto para produção (rede Liquid principal, DePix real, chave `sk_live_` do DePix App), **ainda não implantado e nunca executado com dinheiro real**. Antes de abrir para clientes, veja a [seção 3.4](#34-bloqueios-antes-de-abrir-ao-público).

## Sumário

1. [Visão geral](#1-visão-geral)
2. [Glossário](#2-glossário)
3. [Decisões e pendências](#3-decisões-e-pendências)
4. [Escopo e personas](#4-escopo-e-personas)
5. [Requisitos](#5-requisitos)
6. [Arquitetura](#6-arquitetura)
7. [Fluxos](#7-fluxos)
8. [Modelo de dados](#8-modelo-de-dados)
9. [Estados das operações](#9-estados-das-operações)
10. [API](#10-api)
11. [Integrações com provedores](#11-integrações-com-provedores)
12. [Taxa da rede paga pelo operador](#12-taxa-da-rede-paga-pelo-operador)
13. [Carteira (front-end)](#13-carteira-front-end)
14. [Segurança e privacidade](#14-segurança-e-privacidade)
15. [Configuração](#15-configuração)
16. [Implantação](#16-implantação)
17. [Operação](#17-operação)
18. [Testes](#18-testes)
19. [Decisões de arquitetura (ADRs)](#19-decisões-de-arquitetura-adrs)
20. [Conformidade](#20-conformidade)
21. [Rastreabilidade](#21-rastreabilidade)
22. [Histórico de alterações](#22-histórico-de-alterações)

---

## 1. Visão geral

Carteira web **não custodial** para pessoa física:

- depositar reais por Pix e receber DePix;
- guardar, enviar e receber DePix na rede Liquid;
- sacar DePix para uma chave Pix;
- **comerciantes:** cobrar clientes por Pix e sacar, usando a própria conta Pix2DePix ([seção 11.4](#114-pix2depix-área-do-comerciante)).

As chaves ficam só no dispositivo do usuário. O servidor nunca guarda saldo nem chaves dos usuários. A conversão Pix ↔ DePix da pessoa física é feita pelo [DePix App](https://depixapp.com/docs); a do comerciante, pelo [Pix2DePix](https://www.pix2depix.com/docs), na conta do próprio comerciante. O nome do produto não foi definido; o código usa `depix-wallet`.

| Parte | Tecnologia | Pasta |
|---|---|---|
| API | NestJS 12, Node 26, TypeScript | `apps/api` |
| Carteira e painel | Next.js 16 exportado estático, React 19, LWK (WASM) | `apps/web` |
| Banco | PostgreSQL 17 | `apps/api/migrations` |
| Contrato da API | OpenAPI 3.1 | [openapi.yaml](openapi.yaml) |

## 2. Glossário

| Termo | Significado |
|---|---|
| DePix | Ativo da Liquid referenciado em real (1 DePix = R$ 1), id `02f22f8d…5189`, 8 casas decimais |
| Liquid | Sidechain do Bitcoin com transações confidenciais |
| L-BTC | Bitcoin na Liquid; paga a taxa da rede |
| Sats | Menor unidade: 1 DePix = 100.000.000 sats; R$ 0,01 = 1.000.000 sats |
| Saída explícita | Saída com valor e ativo públicos; as normais são confidenciais |
| PSET | Transação parcialmente assinada, trocada entre carteira e API |
| Seed / 12 palavras | Segredo que gera todas as chaves da carteira |
| Operador | A empresa que roda o sistema; tem uma carteira própria só para pagar taxas da rede |
| Esplora | Serviço que consulta a blockchain (padrão: blockstream.info) |

## 3. Decisões e pendências

### 3.1 Decisões do responsável

| Data | Decisão |
|---|---|
| 2/12/2026 | Stablecoin DePix na Liquid |
| 2/12/2026 | Produto para terceiros, pessoa física |
| 2/12/2026 | Seguir com o recorte do MVP proposto ("pode seguir") |
| 2/12/2026 | DePix App como provedor Pix (documentação enviada) |
| 2/12/2026 | Só produção, sem modo de teste |
| 2/12/2026 | O operador paga a taxa da rede dos saques na mesma transação |
| 2/12/2026 | Manter esta documentação completa e atualizada a cada implementação |
| 2/12/2026 | Pix2DePix é uma integração separada, para comerciantes, com a conta do próprio comerciante |
| 2/12/2026 | Implementar a Área do comerciante conforme o desenho aprovado |

### 3.2 Suposições (propostas, não confirmadas)

- Integrar o DePix existente, sem emitir moeda própria.
- Stack: NestJS + Next.js, PostgreSQL, monolito modular, Docker.
- Limites internos da [seção 5.1](#51-limites-padrão) e disponibilidade de 99,5%.
- Sem taxa própria, porque não há modelo de receita definido.

### 3.3 Em aberto

- Por que o produto existe, diferencial, receita, prazo, orçamento e equipe.
- Se o DePix App autoriza usar uma única chave `wallet_*` para atender clientes.
- Retenção de dados (LGPD) e base legal.

### 3.4 Bloqueios antes de abrir ao público

1. **Parecer jurídico** sobre autorização do BACEN ([seção 20](#20-conformidade)).
2. **Autorização escrita do DePix App** para atender terceiros com a chave ([seção 11.2](#112-limites-do-depix-app)).
3. **Abastecer o endereço de L-BTC do operador** ([seção 17.1](#171-l-btc-do-operador)).
4. **MFA no painel** e, de preferência, painel em domínio separado.
5. Teste de intrusão, métricas e backup com restauração testada.
6. **Primeiro depósito e saque reais de valor mínimo** feitos pela equipe, conferindo a transação num explorador.

## 4. Escopo e personas

| Entra | Fica fora |
|---|---|
| Criar e restaurar carteira | Custódia de saldo |
| Depósito Pix → DePix | Bitcoin, USDT, trocas entre ativos |
| Saque DePix → Pix, com taxa da rede paga pelo operador | Cartão, crédito, rendimento |
| Enviar e receber DePix | Apps nas lojas Android e iOS |
| Histórico e situação das operações | E-mail, push, inglês |
| Painel interno: operações, trilha, conciliação, bloqueio | Split, taxa própria sobre saque (`merchantFeeBps`) |
| Área do comerciante: conectar Pix2DePix, cobrar, cancelar, sacar | Links de pagamento e loja |

| Persona | Objetivo | Receio |
|---|---|---|
| Titular (pessoa física) | Depositar, guardar e sacar | Perder a seed, errar a chave Pix |
| Suporte | Localizar operação, explicar situação | Ver mais dado pessoal do que precisa |
| Operação | Conciliar, bloquear conta, abastecer L-BTC | Divergência sem dono |
| Auditoria | Consultar a trilha | Registro alterável |
| Comerciante | Cobrar clientes por Pix e receber DePix | Liberar produto antes de o dinheiro ser liberado |

## 5. Requisitos

### 5.1 Limites padrão

Todos configuráveis ([seção 15](#15-configuração)).

| Limite | Valor |
|---|---|
| Valor por operação | R$ 5 a R$ 6.000 |
| Total por CPF/CNPJ por dia, por tipo | R$ 6.000 (dia de São Paulo; não contam operações falhas, expiradas, canceladas ou devolvidas) |
| Operações por conta por hora | 10 |
| Requisições por IP | 120 por minuto |
| Custo máximo de taxa da rede por saque | 500 sats |
| Orçamento diário de taxa da rede | 100.000 sats |

### 5.2 Requisitos funcionais

| RF | Entradas → saída | Regras e erros | Aceite |
|---|---|---|---|
| RF-01 Criar/restaurar carteira | Senha, 12 palavras → carteira local | Seed cifrada no dispositivo, nunca enviada; senha com 10+ caracteres; na criação, o usuário digita as palavras de volta | **Dado** 12 palavras válidas, **quando** restauro, **então** o endereço é o mesmo. Palavras inválidas são recusadas |
| RF-02 Entrar | Assinatura de desafio → sessão | Chave Ed25519 derivada da seed; desafio de uso único válido por 2 min; sessão de 1 h | **Dado** um desafio usado, **quando** reenvio, **então** recebo 401 |
| RF-03 Depositar | Valor, CPF/CNPJ, endereço, chave de idempotência → Pix copia e cola | CPF/CNPJ (inclusive alfanumérico) e endereço confidencial da rede principal; limites; conta ativa | **Dado** a mesma chave e o mesmo corpo, **quando** repito, **então** recebo a mesma operação e o provedor é chamado uma vez |
| RF-04 Sacar | Valor, chave Pix, CPF/CNPJ → endereço e taxa do provedor | Como RF-03; chave Pix do tipo CPF/CNPJ deve ser do mesmo documento | **Dado** limite diário esgotado, **quando** saco, **então** recebo 422 `daily_limit` |
| RF-05 Enviar e pagar saque | Endereço, valor → txid | Assinado no dispositivo. No saque, a taxa da rede é paga pelo operador; em envios comuns, pelo L-BTC do usuário | **Dado** saldo insuficiente, **quando** envio, **então** vejo o motivo e nada é transmitido |
| RF-06 Histórico | Sessão → operações | Só as próprias; paginação por cursor | **Dado** outra conta, **quando** consulto, **então** recebo 404 |
| RF-07 Webhook | Evento assinado → atualização | Assinatura HMAC com tolerância de 5 min; a situação vem da consulta ao provedor, nunca do corpo | **Dado** assinatura errada, **então** 401. **Dado** corpo com situação forjada, **então** vale a consultada |
| RF-08 Conciliação | Operações abertas → situação | A cada 60 s, até 20 por ciclo; nunca regride situação final | **Dado** webhook perdido, **quando** concilia, **então** a situação é corrigida |
| RF-09 Painel | Token de operador → listas e ações | Papéis `support`, `operator`, `auditor`; CPF mascarado | **Dado** `support`, **quando** bloqueia conta, **então** 403 |
| RF-10 Auditoria | Ação → registro | Somente inserção, sem dado pessoal | **Dado** um registro, **quando** tento alterar, **então** o banco recusa |
| RF-11 Taxa do saque | Saque pendente → transação co-assinada | Só a moeda reservada, custo ≤ limite, paga o endereço (e, no DePix App, a taxa) do provedor; uma transação por saque. Vale para pessoa física e comerciante | **Dado** troco desviado ao usuário, **quando** envio, **então** 422 e nada é assinado |
| RF-12 Conectar comerciante | Chave `p2d_live_`, segredo do webhook → plano e taxas | Chave conferida no Pix2DePix; guardada cifrada; `p2d_test_` recusada; desconectar apaga a chave e mantém o histórico | **Dado** uma chave recusada pelo provedor, **quando** conecto, **então** 422 `merchant_key_invalid` |
| RF-13 Cobrar | Valor (R$ 10 a R$ 5.000), CPF/CNPJ do pagador, descrição → QR | Nosso id vai como `externalId` e `Idempotency-Key`; CPF do pagador não é guardado; cancelamento só antes do pagamento | **Dado** uma falha de rede, **quando** repito com a mesma chave, **então** existe uma única cobrança |
| RF-14 Sacar (comerciante) | Valor do Pix (R$ 10 a R$ 6.000), chave, CPF/CNPJ → cotação, endereço e valor exato | Cotação antes; chave CPF/CNPJ deve ser do mesmo documento; a carteira envia o valor exato com a taxa da rede paga pelo operador | **Dado** saldo insuficiente, **quando** cotar, **então** vejo quanto falta e nada é criado |

Exceções gerais: falha do provedor → 503 e operação `failed`, sem reenvio automático; conta bloqueada → 403; provedor fora do ar na conciliação → nova tentativa no ciclo seguinte.

### 5.3 Requisitos não funcionais

| Tema | Meta | Situação |
|---|---|---|
| Segurança | OWASP ASVS nível 2 | Meta; sem auditoria externa |
| Privacidade | CPF/CNPJ e chave Pix cifrados (AES-256-GCM) | Implementado |
| Desempenho | p95 < 300 ms, fora o provedor | Não medido |
| Disponibilidade | 99,5% | Depende da hospedagem |
| RPO/RTO | 24 h / 4 h | Depende da hospedagem |
| Acessibilidade | WCAG 2.1 AA | Meta; rótulos, foco visível, contraste; sem auditoria |
| Observabilidade | Logs JSON e `/health` | Implementado; métricas e tracing não |

## 6. Arquitetura

### 6.1 Contexto e containers

```mermaid
flowchart LR
  U[Pessoa física] --> W[Carteira PWA<br/>Next.js estático + LWK]
  O[Suporte / Operação / Auditoria] --> W
  W -->|HTTPS JSON| A[API NestJS]
  W -->|saldo, histórico, transmissão| E[Esplora Liquid]
  A -->|moedas do operador, transmissão| E
  A --> D[(PostgreSQL)]
  A -->|Pix da pessoa física| X[DePix App]
  X -->|webhook assinado| A
  A -->|chave do comerciante| Y[Pix2DePix]
  Y -->|webhook assinado| A
```

### 6.2 Módulos da API (`apps/api/src`)

| Arquivo | Responsabilidade |
|---|---|
| `app.ts`, `main.ts` | Montagem, CORS, limite de requisições, filtro de erros, início |
| `config.ts` | Leitura e validação das variáveis de ambiente |
| `auth.ts` | Desafio, sessão, guarda de sessão |
| `operations.ts` | Depósito, saque, limites, idempotência, histórico |
| `depixapp.ts` | Cliente do DePix App e verificação de assinatura do webhook |
| `provider.ts` | Interface do provedor Pix |
| `webhooks.ts` | Recebe o webhook do DePix App |
| `reconciler.ts` | Conciliação periódica (pessoa física e comerciante) |
| `merchant.ts` | Área do comerciante: conexão, cobranças, saques, webhook, conciliação |
| `pix2depix.ts` | Cliente do Pix2DePix e verificação de assinatura do webhook |
| `sponsor.ts` | Reserva de L-BTC do operador e co-assinatura do saque (pessoa física e comerciante) |
| `liquid-tx.ts` | Leitura de transações Liquid (entradas e saídas explícitas) |
| `admin.ts`, `operators.ts`, `create-operator.ts` | Painel, papéis, criação de operador |
| `crypto.ts` | AES-256-GCM, HMAC, hash, Ed25519 |
| `validation.ts` | CPF/CNPJ, chave Pix, endereço Liquid |
| `status.ts` | Situações e mapeamento do provedor |
| `db.ts`, `migrate.ts` | Transações, auditoria, migrações |
| `http.ts` | Erros RFC 7807 e validação de entrada |

### 6.3 Carteira (`apps/web`)

| Arquivo | Responsabilidade |
|---|---|
| `app/page.tsx` | Telas: criar, restaurar, desbloquear, início, depósito, saque, envio, recebimento |
| `app/painel/page.tsx` | Painel interno |
| `components/merchant.tsx` | Área do comerciante |
| `components/ui.tsx` | Envio assinado (com taxa paga pelo operador), copiar e QR |
| `lib/wallet.ts` | Carteira LWK: endereços, saldo, sincronização, montagem e assinatura |
| `lib/vault.ts` | Cifragem da seed com a senha |
| `lib/auth.ts` | Chave de login derivada da seed |
| `lib/api.ts` | Chamadas à API |
| `lib/money.ts` | Conversões sem ponto flutuante |
| `scripts/csp.mjs` | Gera `nginx.conf` com a CSP por hash |

## 7. Fluxos

### 7.1 Login

1. A carteira deriva a chave Ed25519 da seed (HKDF-SHA256, `info = auth-v1`).
2. `POST /v1/auth/challenge` devolve um desafio.
3. A carteira assina `depix-wallet login:<nonce>` e chama `POST /v1/auth/session`.
4. A conta é criada no primeiro login. A sessão dura 1 h e é renovada automaticamente.

### 7.2 Depósito

```mermaid
sequenceDiagram
  participant W as Carteira
  participant A as API
  participant P as DePix App
  W->>A: POST /v1/deposits + Idempotency-Key
  A->>A: valida, trava conta e CPF, checa limites, grava "creating"
  A->>P: POST /api/deposit (Idempotency-Key = id da operação)
  P-->>A: id + Pix copia e cola
  A-->>W: operação "pending"
  Note over W: usuário paga no app do banco
  P->>A: webhook assinado (só aviso)
  A->>P: consulta a situação
  A->>A: aplica a transição e audita
```

O DePix chega ao endereço da carteira. O provedor pode reter o valor por até 14 dias.

### 7.3 Saque

```mermaid
sequenceDiagram
  participant W as Carteira
  participant A as API
  participant P as DePix App
  participant E as Esplora
  W->>A: POST /v1/withdrawals
  A->>P: POST /api/withdraw
  P-->>A: endereço, valor, taxa do provedor e endereço da taxa
  A-->>W: operação "pending"
  W->>A: POST /v1/withdrawals/:id/sponsor/reserve
  A->>E: moedas de L-BTC do operador
  A-->>W: moeda reservada por 15 min
  W->>W: monta a transação e assina a parte do usuário
  W->>A: POST /v1/withdrawals/:id/sponsor {pset}
  A->>A: confere, assina a parte do operador e guarda
  A->>E: transmite
  A-->>W: txid e transação
  P->>A: webhook; a API consulta e conclui
```

A transação tem: saída confidencial ao provedor, saída **explícita** de DePix com a taxa do provedor, troco de DePix ao usuário, troco **explícito** de L-BTC ao operador e a taxa da rede.

### 7.4 Comerciante

```mermaid
sequenceDiagram
  participant C as Comerciante (carteira)
  participant A as API
  participant P as Pix2DePix
  C->>A: POST /v1/merchant/charges
  A->>P: POST /v1/charges (externalId = id, chave do comerciante)
  P-->>A: QR, taxa, líquido
  A-->>C: cobrança "awaiting_payment"
  Note over C: cliente paga o QR
  P->>A: webhook assinado com o segredo do comerciante
  A->>P: GET /v1/charges/:id
  Note over A: "paid_pending_settlement" e, 24 h depois, "settled"
```

O DePix líquido cai no endereço padrão da conta Pix2DePix do comerciante. No saque, a API cota, cria e devolve o endereço e o valor exato; a carteira envia esse valor com a taxa da rede paga pelo operador, como no [7.3](#73-saque), mas sem saída de taxa do provedor.

### 7.5 Envio comum

Fora dos saques, a carteira monta, assina e transmite sozinha, pagando a taxa com o L-BTC do usuário. Sem L-BTC, mostra "Falta L-BTC para a taxa da rede".

## 8. Modelo de dados

Migrações em `apps/api/migrations`, aplicadas em ordem e uma única vez (tabela `schema_migration`, com trava consultiva).

| Migração | Conteúdo |
|---|---|
| `001_init.sql` | Tabelas base e gatilho de auditoria |
| `002_withdrawal_fee.sql` | Valor ao provedor e taxa do provedor no saque |
| `003_drop_simulator.sql` | Remove a tabela do simulador |
| `004_fee_sponsor.sql` | Transação do saque e moedas do operador |
| `005_merchant.sql` | Comerciante, cobranças e saques do comerciante; moeda do operador também para saque do comerciante |

```mermaid
erDiagram
  account ||--o{ session : tem
  account ||--o{ operation : cria
  operation ||--o{ sponsor_utxo : reserva
  operation ||--o{ audit_log : gera
  operator ||--o{ audit_log : gera
  account ||--o| merchant : ativa
  merchant ||--o{ merchant_charge : cria
  merchant ||--o{ merchant_withdrawal : cria
  merchant_withdrawal ||--o{ sponsor_utxo : reserva
```

| Tabela | Colunas principais | Observações |
|---|---|---|
| `account` | `id`, `public_key` (única), `status` (`active`/`blocked`) | Sem nome, e-mail ou senha |
| `auth_challenge` | `nonce`, `public_key`, `expires_at` | Apagado ao usar |
| `session` | `token_hash`, `account_id`, `expires_at` | Só o hash do token |
| `operator` | `name`, `role`, `token_hash`, `active` | Papéis do painel |
| `operation` | `kind`, `status`, `amount_cents`, `payout_cents`, `deposit_cents`, `fee_cents`, `fee_address`, `tax_id_enc`, `tax_id_hmac`, `pix_key_enc`, `liquid_address`, `pix_code`, `provider_id`, `provider_status`, `idempotency_key`, `request_hash`, `sponsor_txid`, `sponsor_hex` | Única por (conta, chave de idempotência) |
| `audit_log` | `actor_type`, `actor_id`, `action`, `target_id`, `detail` | Gatilho recusa `UPDATE`, `DELETE`, `TRUNCATE` |
| `sponsor_utxo` | `outpoint`, `operation_id` ou `merchant_withdrawal_id`, `value_sats`, `reserved_until`, `spent_at`, `fee_sats` | Moedas do operador reservadas ou gastas; exatamente um dos dois alvos |
| `merchant` | `account_id` (única), `status`, `api_key_enc`, `webhook_secret_enc`, plano, taxas, prazo, limites | Chave e segredo cifrados; apagados ao desconectar |
| `merchant_charge` | `status`, `amount_cents`, `fee_cents`, `net_cents`, `payer_tax_masked`, `p2d_id`, `qr_code`, `expires_at`, `settlement_estimated_at`, `settled_at`, `blockchain_txid`, `failure_code` | Sem o CPF do pagador; única por (comerciante, chave de idempotência) |
| `merchant_withdrawal` | `status`, `amount_cents`, `depix_cents`, `fee_cents`, `payout_cents`, `pix_key_type`, `payee_tax_masked`, `p2d_id`, `deposit_address`, `end_to_end_id`, `sponsor_txid`, `sponsor_hex` | Sem a chave Pix nem o CPF por extenso |

| Dado | Classe | Proteção | Retenção |
|---|---|---|---|
| Seed | Crítico | Nunca sai do dispositivo | Do usuário |
| CPF/CNPJ, chave Pix | Pessoal | AES-256-GCM; HMAC para limites; mascarado no painel | A definir |
| Chave e segredo do Pix2DePix | Credencial do comerciante | AES-256-GCM; nunca devolvidos | Até desconectar |
| CPF do pagador do comerciante | Pessoal | Não guardado; só a versão mascarada pelo provedor | A definir |
| Operação | Financeiro | Acesso só pela própria conta | A definir |
| Auditoria | Interno | Somente inserção, sem dado pessoal | A definir |

## 9. Estados das operações

| Situação | Significado | Final |
|---|---|---|
| `creating` | Gravada, aguardando o provedor | Não; vira `failed` após 5 min |
| `pending` | Aguardando o pagamento | Não |
| `processing` | Pago, em liquidação | Não |
| `review` | Em análise no provedor, ou erro que ainda pode se resolver | Não |
| `expired` | Prazo encerrado | Não; acompanhada por 2 dias por pagamento tardio |
| `completed` | Concluída | Sim |
| `failed` | Falhou sem movimentar dinheiro | Sim |
| `canceled` | Cancelada pelo provedor | Sim |
| `refunded` | Devolvida | Sim |

Uma situação final nunca muda. Situação desconhecida do provedor é ignorada.

**Comerciante:** a situação é a do Pix2DePix, sem tradução. A API grava sempre o que a consulta ao provedor devolve.

| Cobrança | Significado |
|---|---|
| `creating` | Gravada aqui, aguardando o provedor |
| `created`, `awaiting_payment` | Aguardando o Pix; o QR aparece só aqui |
| `paid_pending_settlement` | Pago; retenção antifraude (24 h). **Não liberar produto** |
| `settled` | DePix liberado ao comerciante. Final |
| `expired`, `canceled` | Ainda podem voltar a andar se o QR for pago; acompanhadas por 7 dias |
| `failed`, `refunded` | Finais |

| Saque | Significado |
|---|---|
| `creating` | Gravado aqui, aguardando o provedor |
| `awaiting_deposit` | Aguardando o DePix no endereço do saque |
| `processing` | DePix recebido, Pix a caminho |
| `paid`, `failed` | Finais. Em `failed` o DePix fica com o Pix2DePix e o suporte deles resolve |

| DePix App | Depósito | Saque |
|---|---|---|
| `pending` / `unsent` | `pending` | `pending` |
| `under_review`, `pending_pix2fa`, `will_refund`, `error` | `review` | `error` → `review` |
| `approved`, `delayed` / `sending` | `processing` | `processing` |
| `depix_sent` / `sent` | `completed` | `completed` |
| `refunded` | `refunded` | `refunded` |
| `canceled` / `cancelled` | `canceled` | `canceled` |
| `expired` | `expired` | `expired` |

## 10. API

Contrato completo: [openapi.yaml](openapi.yaml). Erros em `application/problem+json` (RFC 7807), com `code` estável.

| Método e caminho | Autenticação | Uso |
|---|---|---|
| `GET /health` | — | API e banco disponíveis |
| `POST /v1/auth/challenge` | — | Pede desafio |
| `POST /v1/auth/session` | — | Abre sessão |
| `DELETE /v1/auth/session` | Sessão | Encerra sessão |
| `POST /v1/deposits` | Sessão + `Idempotency-Key` | Cria depósito |
| `POST /v1/withdrawals` | Sessão + `Idempotency-Key` | Cria saque |
| `GET /v1/operations?limit&before` | Sessão | Histórico |
| `GET /v1/operations/:id` | Sessão | Uma operação |
| `POST /v1/withdrawals/:id/sponsor/reserve` | Sessão | Reserva L-BTC do operador |
| `POST /v1/withdrawals/:id/sponsor` | Sessão | Co-assina e transmite o saque |
| `POST /v1/webhooks/depixapp` | Assinatura `X-DePix-Signature` | Aviso do provedor |
| `GET /v1/merchant` | Sessão | Situação da área do comerciante |
| `POST /v1/merchant/connect` | Sessão | Conecta a conta Pix2DePix |
| `DELETE /v1/merchant` | Sessão | Desconecta e apaga a chave |
| `POST /v1/merchant/charges` | Sessão + `Idempotency-Key` | Cria cobrança |
| `GET /v1/merchant/charges?limit&before` | Sessão | Lista cobranças |
| `GET /v1/merchant/charges/:id` | Sessão | Uma cobrança |
| `POST /v1/merchant/charges/:id/cancel` | Sessão | Cancela cobrança não paga |
| `GET /v1/merchant/withdrawals/quote?amountCents` | Sessão | Cota saque sem criar |
| `POST /v1/merchant/withdrawals` | Sessão + `Idempotency-Key` | Cria saque |
| `GET /v1/merchant/withdrawals?limit&before`, `GET /v1/merchant/withdrawals/:id` | Sessão | Saques |
| `POST /v1/merchant/withdrawals/:id/sponsor/reserve`, `POST /v1/merchant/withdrawals/:id/sponsor` | Sessão | Taxa da rede paga pelo operador |
| `POST /v1/webhooks/pix2depix/:merchantId` | `X-P2D-Timestamp` + `X-P2D-Signature` | Aviso do Pix2DePix |
| `GET /v1/admin/operations?status` | Operador | Últimas 100, CPF mascarado |
| `GET /v1/admin/operations/:id/events` | Operador | Trilha da operação |
| `POST /v1/admin/accounts/:id/status` | Operador `operator` | Bloquear ou liberar, com motivo |
| `POST /v1/admin/reconcile` | Operador `operator` | Conciliar agora |
| `GET /v1/admin/audit` | Operador `auditor` | Últimos 200 registros |

**Idempotência:** a mesma `Idempotency-Key` com o mesmo corpo devolve a mesma operação; com outro corpo, 409. A carteira gera uma chave por conjunto de dados e só a troca quando o servidor responde de forma definitiva.

| Código | HTTP | Quando |
|---|---|---|
| `invalid_request` | 400 | Campo inválido (nome do campo na mensagem) |
| `unauthorized` | 401 | Sessão, desafio, token ou assinatura inválidos |
| `forbidden` | 403 | Papel sem permissão |
| `account_blocked` | 403 | Conta bloqueada |
| `not_found` | 404 | Inexistente ou de outra conta |
| `idempotency_conflict` | 409 | Chave reutilizada com outros dados |
| `not_payable`, `already_paid`, `not_reserved` | 409 | Saque fora de estado para pagar |
| `amount_limit`, `daily_limit`, `hourly_limit`, `pix_key_owner` | 422 | Limites e regras locais |
| `payer_velocity_limit`, `amount_out_of_range`, `validation_error`, `provider_refused`, `first_withdraw_tax_number_mismatch` | 422 | Recusa do provedor |
| `sponsor_invalid_tx` | 422 | Transação do saque não confere; nada foi assinado |
| `provider_unavailable` | 503 | Provedor fora do ar; nada foi cobrado |
| `sponsor_unavailable` | 503 | Sem L-BTC livre, orçamento atingido ou Esplora fora do ar |
| `merchant_not_connected` | 409 | Área do comerciante sem conta conectada |
| `in_progress` | 409 | A mesma criação ainda está em andamento; repetir em segundos |
| `merchant_key_invalid` | 422 | Chave do Pix2DePix recusada; conectar de novo |
| `p2d_<código>` | 422 | Recusa do Pix2DePix, com a mensagem dele (por exemplo `p2d_provider_error`, `p2d_charge_not_cancelable`) |
| `merchant_provider_unavailable` | 503 | Pix2DePix fora do ar ou limite atingido; repetir com a mesma chave não duplica |

## 11. Integrações com provedores

### 11.1 DePix App (pessoa física)

Fonte: documentação enviada pelo responsável em 2/12/2026. Código: `apps/api/src/depixapp.ts`.

| Uso interno | DePix App | Observação |
|---|---|---|
| Criar depósito | `POST /api/deposit` | Escopo `wallet_write`; `Idempotency-Key` = id da operação |
| Criar saque | `POST /api/withdraw` | Modo "você envia"; `refundAddress` = endereço da carteira |
| Situação | `GET /api/deposits/:id`, `GET /api/withdrawals/:id` | Escopo `wallet_read` |
| Webhook | `POST /v1/webhooks/depixapp` | `t=<unix>,v1=<HMAC-SHA256 de "t.corpo">` |

Na resposta do saque, a API confere que `depositAmountInCents + fee_cents = totalDepositAmountInCents = valor pedido`; se não conferir, recusa. Sem a saída da taxa (`fee_cents` para `fee_address`, explícita, na mesma transação), **os fundos se perdem**.

Recusas que dependem do usuário viram 422 com mensagem; as que dependem da conta do operador (`key_limit_exceeded`, `account_limit_exceeded`, `insufficient_scope`, 401, 429, 503) viram 503 e ficam no log com código e `request_id`, sem dados pessoais.

**Taxas citadas pelo provedor:** depósito: 2% + R$ 0,99. Saque: 1% + R$ 1 até R$ 100, 2% acima. A própria documentação diz que são ilustrativas.

### 11.2 Limites do DePix App

| Limite documentado | Efeito |
|---|---|
| `wallet_*` descrito como depósito **pessoal** do dono da conta | Atender clientes exige autorização escrita |
| 2 depósitos e 2 saques por minuto, **por chave** | Vale para todos os usuários juntos |
| 30 chamadas por minuto por conta | Conciliação limitada a 20 por ciclo |
| R$ 100 por transação e R$ 500 por dia por chave (padrão) | Ajustável ao criar a chave |
| Até o primeiro saque concluído, só para o CPF/CNPJ do primeiro depósito | Outro cliente recebe recusa |
| 2 QRs por CPF a cada 30 min | Mensagem própria na tela |
| Retenção de até 14 dias conforme o nível da conta | Não prometer depósito instantâneo |

### 11.3 Diferença de custódia entre os dois

No DePix App, cada depósito informa o endereço da carteira do usuário. Na cobrança comum do Pix2DePix não há endereço por cobrança: o DePix vai para o endereço padrão da conta. Por isso o Pix2DePix só é usado com a conta **do próprio comerciante**, recebendo para ele mesmo; usar uma conta do operador para atender pessoas físicas tornaria o sistema custodial.

### 11.4 Pix2DePix (área do comerciante)

Fonte: [documentação](https://www.pix2depix.com/docs) enviada em 2/12/2026. Código: `apps/api/src/pix2depix.ts` e `merchant.ts`.

| Uso interno | Pix2DePix | Observação |
|---|---|---|
| Conferir a chave | `GET /v1/account` | Só ambiente `live`; guarda plano, taxa, parcela fixa, prazo e limites |
| Cobrar | `POST /v1/charges` | `externalId` e `Idempotency-Key` = nosso id; repetir devolve a mesma cobrança |
| Achar cobrança perdida | `GET /v1/charges?externalId=` | Usado pela conciliação |
| Situação | `GET /v1/charges/:id`, `GET /v1/withdrawals/:id` | A verdade; o webhook é só aviso |
| Cancelar | `POST /v1/charges/:id/cancel` | O QR continua pagável no banco |
| Cotar e sacar | `GET /v1/withdrawals/quote`, `POST /v1/withdrawals` | Modo "valor do Pix"; a API exige `deposit.amountInCents = depixInCents = payout + taxa` |
| Webhook | `POST /v1/webhooks/pix2depix/:merchantId` | `v1=` + HMAC-SHA256 de `timestamp.corpo`, tolerância de 300 s, segredo de cada comerciante |

**Diferenças em relação ao DePix App:**
- A criação é idempotente no provedor. Por isso, depois de uma falha de rede, a API repete a criação com o mesmo `externalId` (após 30 s) em vez de marcar como falha. A conciliação encontra, pelo `externalId`, o que foi criado sem resposta; após 5 min sem nada, marca `failed` com `not_created`.
- O saque não exige saída de taxa do provedor: basta o valor exato no endereço do saque. Enviar a menos deixa o saque parado; enviar a mais não aumenta o Pix.
- Retenção antifraude de 24 h entre pago e liberado.

| Limite ou taxa documentado | Valor |
|---|---|
| Cobrança | R$ 10 a R$ 5.000; plano (exemplo: 1,99%) + R$ 0,99 fixos |
| Saque | R$ 10 a R$ 6.000 no Pix; R$ 3 fixos abaixo de R$ 100, percentual acima (3% no exemplo; os termos citam 2% acima de R$ 2.000) |
| Uso da API | 120 requisições por minuto por chave |
| Webhook | Pelo menos uma entrega, novas tentativas por até 24 h, timeout de 10 s |
| Termos | "Uma conta por pessoa"; nada sobre revenda ou uso por terceiros |

## 12. Taxa da rede paga pelo operador

Sem isso, quem tem só DePix não consegue sacar, porque a taxa da Liquid é paga em L-BTC.

**Como funciona:**

1. A carteira do operador (`OPERATOR_MNEMONIC`) guarda L-BTC em **saídas explícitas** no endereço não confidencial do índice 0 (`ex1…`, escrito no log ao iniciar).
2. A reserva escolhe uma moeda livre com pelo menos o dobro do custo máximo e a prende ao saque por 15 minutos.
3. A carteira do usuário usa essa moeda como entrada externa, gasta só suas moedas de DePix e devolve o troco de L-BTC, explícito, ao endereço do operador.
4. Antes de assinar, a API confere:
   - a única moeda do operador gasta é a reservada;
   - o operador perde no máximo `SPONSOR_MAX_FEE_SATS`;
   - há saída para o endereço do provedor;
   - há a saída explícita de DePix com a taxa exata do provedor.
5. A API assina só a parte dela, finaliza, guarda a transação e transmite.

**Garantias:**

- **Pagamento único:** um segundo pedido, de qualquer aparelho, devolve a mesma transação; a rede só a aceita uma vez.
- **Limite diário:** o gasto total é limitado por `SPONSOR_DAILY_SATS`.
- **Exposição:** se a seed do operador vazar, perde-se só o L-BTC guardado nela.

O mesmo serviço paga a taxa da rede dos **saques do comerciante** (Pix2DePix). Nesse caso a conferência exige a saída para o endereço do saque e não há saída de taxa do provedor.

**Limitações:**

- O saldo do operador é público.
- A carteira do operador precisa ser sincronizada antes de assinar; a API sincroniza ao iniciar e de novo no primeiro uso, se falhar.
- Envios comuns não são patrocinados.

## 13. Carteira (front-end)

| Tema | Como funciona |
|---|---|
| Seed | 12 palavras BIP39; criação pede confirmação das palavras |
| Armazenamento | `localStorage` `depix-wallet`: seed cifrada com PBKDF2-SHA256 (600.000 iterações) + AES-256-GCM |
| Senha esquecida | Só com as 12 palavras; o app avisa antes de apagar |
| Endereços | Confidenciais (`lq1…`), descriptor `wpkh` + SLIP-77 |
| Sincronização | Esplora a cada 2 min, 5 consultas em paralelo; lista Pix a cada 30 s |
| Pagamento de saque | Guardado em `localStorage` `depix-paid:<id>`; "Transmitir de novo" reenvia a mesma transação |
| Valores | Inteiros (`bigint`), nunca ponto flutuante |
| CSP | Só scripts próprios por hash, `wasm-unsafe-eval`, conexões só à API e ao Esplora, `frame-ancestors 'none'`, `form-action 'none'` |
| Painel | `/painel/`, token de operador só em memória; botão desativado até a página carregar |
| Instalação | Manifesto PWA; sem service worker |

## 14. Segurança e privacidade

### 14.1 Ameaças (STRIDE)

| Ameaça | Mitigação | Resíduo |
|---|---|---|
| **S** Fingir ser outra conta | Desafio Ed25519 de uso único | Seed roubada dá acesso total |
| **T** Webhook forjado | HMAC com prazo + consulta ao provedor | |
| **T** API comprometida troca o endereço de saque | Destino mostrado antes de assinar | O usuário não consegue validar o endereço do provedor |
| **R** Operador nega ação | Auditoria somente inserção | Superusuário do banco pode desativar o gatilho |
| **I** Vazamento do banco | Campos cifrados; tokens só em hash | Valores e endereços legíveis |
| **I** XSS lê a seed | CSP restritiva, sem script de terceiros | Painel e carteira compartilham origem |
| **I** Esplora associa endereços ao IP | | Usar Esplora próprio (`ESPLORA_URL`, `NEXT_PUBLIC_ESPLORA_URL`) |
| **E** Usuário tenta desviar L-BTC do operador | Conferência antes de assinar, custo máximo, orçamento diário | Perda limitada à taxa máxima por saque |
| **I** Seed do operador vaza | Variável de ambiente; saldo pequeno | Perde-se o L-BTC guardado nela |
| **D** Abuso | Limites por IP, conta e CPF | Sem WAF |
| **E** Suporte executa ação de operação | Papéis no servidor | Painel sem MFA |

### 14.2 Regras

- Segredos só por variável de ambiente; nada no repositório.
- CPF e chave Pix nunca em log; erros 5xx registram só a pilha.
- Auditoria sem dados pessoais; o motivo de bloqueio é limitado a 200 caracteres e não deve conter dados pessoais.

### 14.3 Incidente

Parar a API, preservar logs e banco, trocar segredos e acionar jurídico e encarregado para avaliar a comunicação à ANPD e aos titulares.

## 15. Configuração

### 15.1 API

| Variável | Obrigatória | Padrão | Uso |
|---|---|---|---|
| `DATABASE_URL` | Sim | | PostgreSQL |
| `DATA_KEY` | Sim | | 64 hex; cifra CPF e chave Pix. Perdê-la torna esses dados ilegíveis |
| `HMAC_KEY` | Sim | | 64 hex; trocá-la zera a contagem diária por CPF |
| `WEBHOOK_SECRET` | Sim | | Webhook Secret do DePix App |
| `DEPIX_API_KEY` | Sim | | `sk_live_…` com `wallet_read` e `wallet_write`; `sk_test_` é recusada |
| `WEB_ORIGIN` | Sim | | `https://` da carteira (CORS) |
| `OPERATOR_MNEMONIC` | Sim | | 12 palavras só para pagar taxas da rede |
| `DEPIX_API_URL` | Não | `https://api.depixapp.com` | |
| `ESPLORA_URL` | Não | `https://blockstream.info/liquid/api` | |
| `PIX2DEPIX_API_URL` | Não | `https://apiv2.pix2depix.com` | Só HTTPS |
| `SPONSOR_MAX_FEE_SATS` | Não | 500 | Custo máximo por saque |
| `SPONSOR_DAILY_SATS` | Não | 100000 | Orçamento diário |
| `PORT` | Não | 3001 | |
| `TRUST_PROXY` | Não | 0 | Número de proxies na frente (1 no Docker) |
| `LOG_LEVEL` | Não | `log` | `debug`, `log`, `warn`, `error`, `fatal` |
| `RATE_LIMIT_PER_MINUTE` | Não | 120 | Por IP |
| `MIN_CENTS` / `MAX_CENTS` | Não | 500 / 600000 | Por operação |
| `DAILY_CENTS` | Não | 600000 | Por CPF, por dia e por tipo |
| `HOURLY_OPERATION_LIMIT` | Não | 10 | Por conta |
| `RECONCILE_SECONDS` | Não | 60 | |

A API não inicia se alguma variável for inválida, e a mensagem cita só o nome da variável, nunca o valor.

### 15.2 Carteira (no build)

| Variável | Obrigatória | Uso |
|---|---|---|
| `NEXT_PUBLIC_API_URL` | Sim, `https://` | Endereço da API; entra na CSP |
| `NEXT_PUBLIC_ESPLORA_URL` | Não | Esplora próprio; padrão blockstream.info |

Gerar uma chave:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## 16. Implantação

Requer Docker, dois domínios com HTTPS (carteira e API) e uma chave `sk_live_` do DePix App.

1. Gere `DATA_KEY`, `HMAC_KEY` e 12 palavras novas para `OPERATOR_MNEMONIC`; guarde em cofre.
2. Defina no servidor: `DB_PASSWORD`, `DATA_KEY`, `HMAC_KEY`, `WEBHOOK_SECRET`, `DEPIX_API_KEY`, `OPERATOR_MNEMONIC`, `WEB_ORIGIN` e `API_URL`.
3. Suba e aponte o proxy HTTPS para as portas 3000 (carteira) e 3001 (API), que só escutam em `127.0.0.1`:

```powershell
docker compose up -d --build
```

4. No DePix App, configure `default_callback_url` como `https://<api>/v1/webhooks/depixapp`.
5. Abasteça o endereço de L-BTC do operador ([seção 17.1](#171-l-btc-do-operador)).
6. Crie um operador do painel:

```powershell
docker compose exec api node apps/api/dist/create-operator.js Maria operator
```

A imagem da API aplica as migrações ao iniciar. A da carteira gera o site e a CSP no build, servidos por nginx.

**CI** (`.github/workflows/ci.yml`): `npm ci`, `npm audit --audit-level=high`, testes com PostgreSQL 17 e build. Ainda não rodou no GitHub.

## 17. Operação

### 17.1 L-BTC do operador

- Endereço: linha `operator L-BTC address: ex1…` no log da API.
- Envie L-BTC em **vários pagamentos separados** (por exemplo, 10 de 3.000 sats): o número de moedas é o número de saques simultâneos.
- Custo normal por saque: 40 a 60 sats; o troco volta ao mesmo endereço.
- Mantenha só algumas semanas de taxas: é uma carteira quente.

### 17.2 Runbooks

| Situação | Ação |
|---|---|
| `/health` falha | Verificar PostgreSQL e `DATABASE_URL` |
| Operações paradas | Painel → Conciliar; ver `reconciler` no log. `depixapp 429` indica o limite de 30 por minuto |
| `sponsor unavailable` | Sem moeda livre (abastecer), orçamento diário atingido ou Esplora fora do ar |
| `refused to co-sign` | Transação não conferia; nada foi assinado. Repetido na mesma conta, avaliar bloqueio |
| `broadcast of … failed` | A transação está guardada; o usuário pode transmitir de novo |
| `depixapp 401` ou `403` | Chave revogada, expirada ou sem escopo: gerar nova e reiniciar |
| Saque pago parado em "Aguardando" | Conferir no explorador; se faltar a saída da taxa, abrir ticket no DePix App |
| `provider failed` | Não reenviar; o usuário cria nova operação |
| Operador comprometido | `UPDATE operator SET active=false WHERE id=…` |
| Seed do operador vazou | Mover o L-BTC, trocar `OPERATOR_MNEMONIC`, reiniciar, abastecer o novo endereço |
| Comerciante sem atualizações | Conferir se a URL do webhook (mostrada na área do comerciante) está no painel do Pix2DePix e se o segredo foi informado; sem isso, a conciliação atualiza a cada minuto |
| `merchant_key_invalid` | O comerciante revogou ou trocou a chave: conectar de novo |
| Saque do comerciante em `failed` | O DePix ficou no Pix2DePix: o comerciante abre suporte com eles |
| `pix2depix unavailable` no log | Provedor fora do ar ou limite de 120 por minuto; nova tentativa com a mesma chave não duplica |

### 17.3 Deploy, reversão e backup

- **Deploy:** migração e depois nova imagem.
- **Reversão:** imagem anterior; as migrações precisam ser compatíveis com a versão anterior.
- **Backup:** `pg_dump` diário, guardado longe das chaves; testar a restauração antes de abrir ao público.

### 17.4 SLOs (metas, não medidas)

Disponibilidade de 99,5%; p95 abaixo de 300 ms fora o provedor; nenhuma operação aberta sem verificação por mais de 15 min.

## 18. Testes

Use um banco exclusivo: os testes **apagam** o esquema e só aceitam banco com `test` no nome.

```powershell
$env:TEST_DATABASE_URL = 'postgres://USUARIO:SENHA@127.0.0.1:5432/depix_test'; npm test
```

| Arquivo | Testes | Cobre |
|---|---|---|
| `apps/api/test/domain.test.ts` | 16 | CPF/CNPJ, chave Pix, endereço, cifragem, situações, configuração |
| `apps/api/test/api.test.ts` | 37 | Login, depósito, saque, limites, idempotência, concorrência, webhook, conciliação, painel, auditoria |
| `apps/api/test/depixapp.test.ts` | 14 | Contrato do DePix App, erros, assinatura do webhook |
| `apps/api/test/sponsor.test.ts` | 13 | Reserva, co-assinatura, pagamento único, tentativas de fraude, orçamento, leitor de transações |
| `apps/api/test/merchant.test.ts` | 23 | Conexão, cobranças, idempotência com nova tentativa, recusas, cancelamento, webhook, conciliação, saque e taxa da rede do comerciante |
| `apps/web/test/lib.test.ts` | 7 | Cofre, chave de login, valores, restauração |
| `apps/web/test/wallet.test.ts` | 11 | Montagem e assinatura de saque, taxa explícita, troco do operador, endereço não confidencial |

Contagens por bloco de teste; casos parametrizados geram mais execuções. Última execução: **136 na API e 18 na carteira, todos passando**; `npm audit` sem vulnerabilidades.

**Como os testes evitam a rede:** transações Liquid reais são montadas e assinadas offline, a partir de transações inventadas com saídas explícitas. Um Esplora local usa um cabeçalho de bloco real (`test/fixtures/liquid-tip.json`). O DePix App é imitado por um servidor local e por `test/fake-provider.ts`; o Pix2DePix, por `test/fake-pix2depix.ts`. Ambos só existem nos testes.

**Não verificado:**

- chamadas às APIs reais do DePix App e do Pix2DePix;
- transmissão na rede principal;
- um saque real de ponta a ponta;
- Docker e CI em execução;
- as telas da área do comerciante (só o build foi conferido);
- carga, intrusão e acessibilidade.

## 19. Decisões de arquitetura (ADRs)

| ADR | Decisão | Alternativa | Risco aceito |
|---|---|---|---|
| 01 | Monolito modular NestJS + PostgreSQL | Microsserviços, Kafka | Escala vertical primeiro |
| 02 | Next.js exportado estático | SSR | Nenhum segredo no servidor web |
| 03 | Login por chave Ed25519 derivada da seed | E-mail e senha, OAuth | Sem seed não há acesso ao histórico |
| 04 | Após falha do provedor, `failed` e nunca reenviar sozinho | Retentar | O provedor só garante "effectively-once"; um QR ou endereço não exibido não move dinheiro |
| 05 | Webhook é só aviso; a situação vem da consulta | Confiar no corpo | Uma chamada a mais |
| 06 | Conciliação periódica, 20 por ciclo | Só webhook | Limite de 30 chamadas por minuto do provedor |
| 07 | AES-256-GCM em CPF e chave Pix; HMAC separado para limites | Só cifrar o disco | Rotação exige migração |
| 08 | Só produção; o provedor falso existe só nos testes | Modo de teste | Toda verificação manual é com dinheiro real |
| 09 | LWK (WASM) na carteira e na API | Implementar do zero | Biblioteca em versão 0.x |
| 10 | O operador paga a taxa da rede dos saques na transação do usuário ([seção 12](#12-taxa-da-rede-paga-pelo-operador)) | Enviar L-BTC ao usuário; usuário comprar L-BTC | Saldo do operador público; seed quente na API |
| 11 | Seed cifrada por senha no navegador | Passkey | Navegador comprometido expõe a seed ao desbloquear |
| 12 | A transação de cada saque é guardada no servidor e reenviada igual | Só no navegador | Nenhum |
| 13 | Pix2DePix só com a conta do próprio comerciante; chave cifrada no servidor | Conta do operador para todos | Comerciante precisa ter conta no Pix2DePix |
| 14 | No Pix2DePix, repetir a criação após falha de rede (mesmo `externalId`) em vez de falhar | Mesma regra do ADR-04 | Depende da idempotência do provedor, que a documentação garante |
| 15 | Comerciante usa a mesma carteira e o mesmo login, ativando a área com a chave | Cadastro separado | Uma conta só por carteira |

## 20. Conformidade

As fontes regulatórias abaixo são **secundárias** e **exigem parecer jurídico**:

1. Novos prestadores de serviços de ativos virtuais precisariam de autorização prévia do BACEN; o capital citado vai de R$ 10,8 a 37,2 milhões ([Lerian](https://blog.lerian.studio/spsav-o-que-vale-depois-do-prazo-de-30-de-outubro/)).
2. Bancos só poderiam operar com prestadoras autorizadas desde 6/11/2026 ([Transfero](https://transfero.com/pt/artigos/prazo-autorizacao-psav-30-outubro)).
3. Não foi encontrado tratamento para software puramente não custodial. Não custodiar **não garante** dispensa de autorização.
4. KYC/PLD: quem identifica e monitora precisa estar definido em contrato.
5. LGPD: base legal, encarregado, política de privacidade e retenção a definir. O sistema não apaga operações automaticamente.
6. PCI-DSS não se aplica: não há cartão.
7. Comerciantes: KYC e PLD dos pagadores ficam com o Pix2DePix e a instituição dele; o sistema só guarda o CPF mascarado. Responsabilidades contratuais a confirmar com o jurídico.

## 21. Rastreabilidade

| Requisito | Código | Teste |
|---|---|---|
| RF-01 | `apps/web/lib/vault.ts`, `apps/web/lib/wallet.ts` | `lib.test.ts` |
| RF-02 | `apps/api/src/auth.ts`, `apps/web/lib/auth.ts` | `api.test.ts`, `lib.test.ts` |
| RF-03, RF-04, RF-06 | `apps/api/src/operations.ts`, `validation.ts` | `api.test.ts`, `domain.test.ts` |
| RF-05 | `apps/web/lib/wallet.ts` | `wallet.test.ts` |
| RF-07 | `webhooks.ts`, `depixapp.ts` | `api.test.ts`, `depixapp.test.ts` |
| RF-08 | `reconciler.ts` | `api.test.ts` |
| RF-09 | `admin.ts`, `apps/web/app/painel` | `api.test.ts` |
| RF-10 | `migrations/001_init.sql`, `db.ts` | `api.test.ts` |
| RF-11 | `sponsor.ts`, `liquid-tx.ts`, `apps/web/lib/wallet.ts` | `sponsor.test.ts`, `merchant.test.ts`, `wallet.test.ts` |
| RF-12 a RF-14 | `merchant.ts`, `pix2depix.ts`, `apps/web/components/merchant.tsx` | `merchant.test.ts`, `wallet.test.ts` |

## 22. Histórico de alterações

Mais recente primeiro.

| Data | Alteração |
|---|---|
| 2/12/2026 | Repositório git iniciado: quebras de linha no padrão Linux (`.gitattributes`); arquivos `.zip` ficam fora do repositório |
| 2/12/2026 | Área do comerciante com Pix2DePix: conexão, cobranças, cancelamento, saques, webhook e conciliação (migração 005); taxa da rede paga pelo operador também no saque do comerciante; carteira aceita endereço de depósito não confidencial |
| 2/12/2026 | Documentação consolidada neste arquivo; substitui `01-visao-escopo.md`, `02-arquitetura.md` e `03-operacao.md` |
| 2/12/2026 | Taxa da rede dos saques paga pelo operador na transação do usuário; transação de cada saque guardada no servidor (migração 004) |
| 2/12/2026 | Só produção: rede principal, DePix real, `sk_live_`, HTTPS obrigatório; simulador e sandbox removidos (migração 003); proteção contra pagar o saque duas vezes no navegador |
| 2/12/2026 | Integração com o DePix App; taxa do provedor como saída explícita (migração 002); `error` deixou de ser situação final |
| 2/12/2026 | Correção: token do painel podia ir para a URL antes de a página carregar |
| 2/12/2026 | MVP inicial: API, carteira, painel, auditoria, conciliação (migração 001) |
