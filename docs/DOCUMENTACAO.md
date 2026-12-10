# Carteira DePix: documentação completa

> **Documento vivo.** Toda mudança no código atualiza este arquivo na mesma entrega, incluindo o [histórico de alterações](#22-histórico-de-alterações). Última atualização: 3/12/2026.

**Estado atual:** código pronto para produção (rede Liquid principal, DePix real, chave `sk_live_` do DePix App), **ainda não implantado e nunca executado com dinheiro real**. A área do comerciante também funciona no sandbox do Pix2DePix (chave `p2d_test_`), sem dinheiro. Antes de abrir para clientes, veja a [seção 3.4](#34-bloqueios-antes-de-abrir-ao-público).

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
| Esplora | Serviço que consulta a blockchain (padrão: `liquid.network`; a carteira chega a ele pelo próprio domínio, em `/esplora/`) |

## 3. Decisões e pendências

### 3.1 Decisões do responsável

| Data | Decisão |
|---|---|
| 2/12/2026 | Stablecoin DePix na Liquid |
| 2/12/2026 | Produto para terceiros, pessoa física |
| 2/12/2026 | Seguir com o recorte do MVP proposto ("pode seguir") |
| 2/12/2026 | DePix App como provedor Pix (documentação enviada) |
| 2/12/2026 | Só produção, sem modo de teste (substituída em 4/12: a chave `sk_test_` liga o sandbox) |
| 2/12/2026 | O operador paga a taxa da rede dos saques na mesma transação |
| 2/12/2026 | Manter esta documentação completa e atualizada a cada implementação |
| 2/12/2026 | Pix2DePix é uma integração separada, para comerciantes, com a conta do próprio comerciante |
| 2/12/2026 | Implementar a Área do comerciante conforme o desenho aprovado |
| 3/12/2026 | Integração completa com o Pix2DePix (missão enviada): sandbox, split, eventos de webhook com fila, painel administrativo e monitoramento na Liquid |
| 4/12/2026 | "Adicione tudo" da documentação do DePix App, escolhendo: comerciante via DePix App (chave própria de cada comerciante), suporte por tickets no painel, verificação e logs de webhook no painel, e sandbox `sk_test_` para pessoa física. Isso substitui a decisão "só produção" de 2/12 para a pessoa física. As rotas `/api/agents/*` ficaram de fora: servem para um agente de IA abrir a própria conta |

| 9/12/2026 | Produção sem a chave da DePix App (o responsável não tem a `sk_live_`): a API sobe com depósito e saque Pix da pessoa física desligados; carteira, BrSwap e as áreas de comerciante seguem funcionando |

### 3.2 Suposições (propostas, não confirmadas)

- Integrar o DePix existente, sem emitir moeda própria.
- Stack: NestJS + Next.js, PostgreSQL, monolito modular, Docker.
- Limites internos da [seção 5.1](#51-limites-padrão) e disponibilidade de 99,5%.
- Sem taxa própria, porque não há modelo de receita definido.

### 3.3 Em aberto

- Por que o produto existe, diferencial, receita, prazo, orçamento e equipe.
- Se o DePix App autoriza usar uma única chave `wallet_*` para atender clientes.
- Retenção de dados (LGPD) e base legal.
- Conta de parceiro da BrSwap (chaves e wallet Liquid de recebimento) e se a BrSwap aceita a API a partir de carteiras de terceiros.
- ID e casas decimais do USDt na Liquid (usados pela carteira para envio): conferir num explorer antes de qualquer valor real.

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
| Área do comerciante: conectar Pix2DePix, cobrar, cancelar, sacar | Rotas `/api/agents/*` do DePix App (conta aberta por agente de IA) |
| Comerciante via DePix App: links de pagamento Pix e DePix, produtos, cobranças recorrentes com multa e juros | Loja própria hospedada aqui (as páginas de pagamento são as da DePix App) |
| Painel: conta DePix App, verificação, logs de webhook e tickets de suporte | MFA no painel (decisão pendente) |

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
| Requisições por IP | 120 por minuto (webhooks dos provedores ficam fora: a proteção deles é a assinatura) |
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
| RF-12 Conectar comerciante | Ambiente, chave, segredo do webhook → conta | Uma credencial por ambiente (`p2d_live_` e `p2d_test_`), conferida em `GET /v1/account` e guardada cifrada; o ambiente ativo escolhe o que se vê e se cria; remover apaga a chave e mantém o histórico | **Dado** uma chave de outro ambiente, **quando** conecto, **então** 400 sem chamar o provedor |
| RF-13 Cobrar | Valor (R$ 10 a R$ 5.000), CPF/CNPJ e nome do pagador, descrição, metadados (até 20) → QR e copia e cola | Nosso id vai como `externalId` e `Idempotency-Key`; CPF do pagador não é guardado; limites próprios opcionais por cobrança e por dia; cancelamento só antes do pagamento | **Dado** uma falha de rede, **quando** repito com a mesma chave, **então** existe uma única cobrança |
| RF-14 Sacar (comerciante) | Valor do Pix **ou** valor em DePix (nunca os dois), chave (CPF, CNPJ, e-mail, telefone, aleatória), CPF/CNPJ → cotação, endereço e valor exato | Cotação antes; chave CPF/CNPJ deve ser do mesmo documento; em produção a carteira envia o valor exato com a taxa da rede paga pelo operador; no sandbox o envio é simulado | **Dado** os dois valores, **quando** cotar, **então** 400 |
| RF-15 Split | 2 a 10 endereços Liquid da rede principal, percentuais com até 2 casas somando 100 | Validado antes de chamar o provedor; destinos imutáveis; distribuição, txid e falhas registrados; split padrão opcional | **Dado** soma 99,99%, **quando** crio, **então** 400 sem chamar o provedor |
| RF-16 Liquidação | Situação `settled` lida do provedor → registro de liquidação | Só com valor bruto, ambiente e `externalId` iguais; caso contrário marca divergência e não conta como liberado; `paid_pending_settlement` nunca conta como liberado | **Dado** valor divergente, **quando** chega `settled`, **então** nenhum registro de liquidação e `integrityError` |
| RF-17 Eventos de webhook | Evento assinado → fila | Assinatura e prazo de 300 s; deduplicação pelo id; resposta imediata; processamento consultando o provedor; novas tentativas; reprocessamento pelo operador; tipos desconhecidos só registrados | **Dado** o mesmo evento duas vezes, **então** um registro e um processamento |
| RF-18 Painel Pix2DePix | Token de operador → resumo, gráfico, tabelas, eventos, reconciliação | Por ambiente; filtros por data, situação, valor e identificador; nome abreviado e CPF mascarado; reprocessar exige papel `operator` | **Dado** `support`, **quando** reprocessa, **então** 403 |
| RF-20 Detalhes do DePix App | Situação consultada → txid e motivos | `liquid_txid` do saque e `rejection_reasons` do depósito guardados e mostrados (motivos conhecidos traduzidos); 409 `idempotency_in_flight` repetido até 3 vezes com a mesma chave; 429 vira 503 `provider_busy` com `Retry-After`; webhook deduplicado por `X-DePix-Event-Id` e respondido com 503 quando falha, para ser reenviado | **Dado** o mesmo evento duas vezes, **então** o provedor é consultado uma vez |
| RF-21 Sandbox da pessoa física | `DEPIX_API_KEY=sk_test_…` → modo de teste | O prefixo decide; `GET /v1/config` informa; operações marcadas `sandbox`, com limite diário separado; saque de teste nunca é pago na rede (409 `sandbox`); `confirmed` vira `completed`; a carteira mostra faixa "Modo de teste" e esconde Pix e pagamento | **Dado** um saque de teste, **quando** peço a reserva da taxa, **então** 409 `sandbox` sem consultar o Esplora |
| RF-22 Conta DePix App no painel | Token de operador → chave, verificação, logs, tickets | Chave mostrada só com prefixo e 4 últimos caracteres e conferida com `is_live` de `/api/me`; verificação lida por todos e pedida só por `operator`; 50 últimas entregas de webhook e detalhe; tickets: abrir, listar, responder, anexar (PNG, JPEG, WebP, PDF, texto ou JSON, até 3 MB), fechar, avaliar 0 a 10; escrita só por `operator`; entrada validada antes de chamar o provedor | **Dado** `auditor`, **quando** abre ticket, **então** 403 |
| RF-23 Comerciante via DePix App | Chave `sk_` do comerciante → checkouts, produtos, cobranças | Uma chave por ambiente, conferida em `/api/me` (perfil de comerciante e `is_live` igual ao prefixo); checkout Pix (CPF/CNPJ válido) ou DePix (desconto esperado opcional) com `Idempotency-Key`, espelhado e nunca regredindo; simulação só no sandbox; produtos e cobranças (vencimento, recorrência, multa até 20%, juros até 10% ao mês) ficam no DePix App; URL de callback só pode ser o webhook desta conta; webhook verificado com o segredo do comerciante, deduplicado, situação consultada; pagamentos não casados guardados | **Dado** um checkout de outra conta, **quando** consulto, **então** 404 |
| RF-19 Monitoramento na Liquid | txid de liquidação, split e saque pago pelo operador → situação na rede | Só em produção; consulta o Esplora até 2 confirmações | **Dado** txid inexistente, **então** `not_found` |

Exceções gerais: falha do provedor → 503 e operação `failed`, sem reenvio automático; provedor pedindo calma (429) → 503 `provider_busy` com `Retry-After`; conta bloqueada → 403; provedor fora do ar na conciliação → nova tentativa no ciclo seguinte.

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
  W -->|saldo, histórico, transmissão| N[nginx da carteira<br/>/esplora/]
  N --> E[Esplora Liquid<br/>liquid.network]
  A -->|moedas do operador, transmissão| E
  A --> D[(PostgreSQL)]
  A -->|Pix da pessoa física| X[DePix App]
  X -->|webhook assinado| A
  A -->|chave do comerciante| Y[Pix2DePix]
  A -->|chave sk_ do comerciante| X
  Y -->|webhook assinado| A
```

### 6.2 Módulos da API (`apps/api/src`)

| Arquivo | Responsabilidade |
|---|---|
| `app.ts`, `main.ts` | Montagem, CORS (GET, POST, PUT, PATCH, DELETE), limite de requisições, corpo JSON até 100 kB (anexo de ticket até 4,5 MB), filtro de erros, `GET /v1/config`, início |
| `config.ts` | Leitura e validação das variáveis de ambiente |
| `auth.ts` | Desafio, sessão, guarda de sessão |
| `operations.ts` | Depósito, saque, limites, idempotência, histórico |
| `brswap.ts` | Cliente da API de parceiros da BrSwap (cotação, ordem, estado) e verificação de `X-BrSwap-Signature` (HMAC-SHA256 de `t.corpo`, janela de 5 min). Erros carregam status e `error_code`, nunca a mensagem da BrSwap |
| `brswap-routes.ts` | Serviço e rotas da conversão: cotação, criação (com chave de idempotência própria por ordem), consulta com atualização pela BrSwap, lista e webhook. Cada ordem pertence à conta que a criou |
| `pdvdepix.ts` | Cliente da API de parceiros da PDV DePix (matrícula, depósito, transação). Erros carregam status, código e `Retry-After`, nunca a mensagem |
| `pdv-merchant.ts` | Área do comerciante pela PDV DePix: chave `at_` de cada comerciante cifrada, matrícula, cobranças Pix espelhadas e atualizadas por consulta |
| `depixapp.ts` | Cliente do DePix App (envelope de erro, `Retry-After`, repetição de `idempotency_in_flight`), provedor da pessoa física e verificação de assinatura |
| `provider.ts` | Interface do provedor Pix |
| `webhooks.ts` | Recebe o webhook do DePix App (pessoa física), deduplicado por `X-DePix-Event-Id` |
| `admin-depixapp.ts` | Painel: conta DePix App do operador, verificação, logs de webhook, tickets; tradução dos erros do DePix App |
| `merchant-depix.ts` | Comerciante via DePix App: chave por ambiente, checkouts espelhados, produtos, cobranças recorrentes, perfil, webhook do comerciante |
| `reconciler.ts` | Conciliação periódica (pessoa física e comerciante) |
| `merchant.ts` | Área do comerciante: credenciais por ambiente, cobranças, split, saques, liquidação, conciliação |
| `p2d-events.ts` | Webhook do Pix2DePix: verificação, registro, fila e reprocessamento |
| `p2d-status.ts` | Máquinas de estado de cobrança e saque do Pix2DePix |
| `liquid-chain.ts` | Monitoramento de transações na Liquid via Esplora |
| `esplora.ts` | Portão único para o Esplora: tempo limite, pausa pelo `Retry-After` em 429/503, espera crescente com variação em 5xx e falha de rede; encerra o scan da LWK na primeira pausa |
| `admin-p2d.ts` | Painel administrativo do Pix2DePix |
| `p2d-sandbox-check.ts` | Verificador do fluxo completo contra o sandbox real (`npm run p2d:sandbox`) |
| `pix2depix.ts` | Cliente do Pix2DePix: tempo limite, novas tentativas, ritmo por chave, logs sem dados pessoais; verificação de assinatura |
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
| `app/page.tsx` | Telas: criar, restaurar, desbloquear, início, depósito e saque (com taxa estimada), detalhe (txid do provedor, motivos de recusa), envio, recebimento, escolha do provedor do comerciante, faixa de modo de teste |
| `app/painel/page.tsx` | Painel interno |
| `components/merchant.tsx` | Área do comerciante: ambientes, conta, configurações, cobranças, split, saques, simulação no sandbox |
| `components/admin-p2d.tsx` | Aba Pix2DePix do painel interno |
| `components/admin-depixapp.tsx` | Aba Conta DePix App e suporte do painel: chave, verificação, logs de webhook, tickets com anexo e nota |
| `components/merchant-depix.tsx` | Comerciante via DePix App: conexão, ambientes, cobranças avulsas Pix e DePix, simulação, produtos, cobranças recorrentes, pagamentos não casados, conta e perfil |
| `components/merchant-guide.tsx` | Guia do comerciante na própria tela (conexão e conta): o que é, sandbox, produção, webhook, situações, taxas, split, saques, segurança e problemas comuns. Acompanha as seções 11.4 a 11.8 |
| `components/ui.tsx` | Envio assinado (com taxa paga pelo operador), copiar e QR |
| `lib/wallet.ts` | Carteira LWK: endereços (inclusive o endereço fixo do comerciante), saldo, sincronização com tempo limite e pausa pelo `Retry-After`, montagem e assinatura |
| `lib/vault.ts` | Cifragem da seed com a senha |
| `lib/auth.ts` | Chave de login derivada da seed |
| `lib/api.ts` | Chamadas à API |
| `lib/money.ts` | Conversões sem ponto flutuante |
| `scripts/csp.mjs` | Gera `nginx.conf`: CSP por hash (aceita `http` só para `localhost`, usado pela demo) e o repasse de `/esplora/` ao `ESPLORA_UPSTREAM` |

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
  participant Q as Fila de eventos
  participant P as Pix2DePix
  participant L as Esplora (Liquid)
  C->>A: POST /v1/merchant/charges (com ou sem split)
  A->>P: POST /v1/charges ou /v1/split-charges (externalId = nosso id)
  P-->>A: QR, taxa, líquido
  A-->>C: cobrança "awaiting_payment"
  Note over C: cliente paga o QR
  P->>A: webhook assinado
  A->>Q: grava o evento (deduplicado) e responde 200
  Q->>P: GET /v1/charges/:id
  Note over Q: "paid_pending_settlement": não libera nada
  P->>A: webhook "charge.settled"
  Q->>P: GET /v1/charges/:id
  Q->>Q: confere valor, ambiente e externalId; registra a liquidação
  A->>L: acompanha o txid até 2 confirmações
```

O DePix líquido cai no endereço padrão da conta Pix2DePix do comerciante, ou nos destinos do split. No saque, a API cota, cria e devolve o endereço e o valor exato. Em produção, a carteira envia esse valor com a taxa da rede paga pelo operador, como no [7.3](#73-saque), mas sem saída de taxa do provedor. No sandbox, o depósito e o Pix são simulados pelo próprio provedor.

### 7.4.1 Comerciante via DePix App

```mermaid
sequenceDiagram
  participant C as Comerciante (carteira)
  participant A as API
  participant P as DePix App
  C->>A: POST /v1/merchant/depixapp/credentials {sk_…}
  A->>P: GET /api/me (perfil de comerciante, is_live)
  C->>A: POST /v1/merchant/depixapp/checkouts + Idempotency-Key
  A->>P: POST /api/checkouts (mesma Idempotency-Key, metadata.ref = nosso id)
  P-->>A: payment_url, Pix ou endereço DePix
  Note over C: cliente paga pelo link
  P->>A: webhook do comerciante (segredo dele)
  A->>P: GET /api/checkouts/:id
  A->>A: avança o espelho (nunca volta)
```

O dinheiro vai para a conta DePix App do comerciante e, dela, para o endereço Liquid que ele cadastrou no painel da DePix App (a API não pode mudar esse endereço). A tela mostra o endereço fixo da carteira para ele cadastrar. Produtos e cobranças recorrentes ficam na DePix App; a API só repassa, valida antes e audita. Checkouts nascidos de links de produto não são espelhados aqui: aparecem nas estatísticas do produto. Com `is_live` falso, nada deve ser entregue.

### 7.5 Envio comum

Fora dos saques, a carteira monta, assina e transmite sozinha, pagando a taxa com o L-BTC do usuário. Sem L-BTC, mostra "Falta L-BTC para a taxa da rede".

## 8. Modelo de dados

Migrações em `apps/api/migrations`, aplicadas em ordem e uma única vez (tabela `schema_migration`, com trava consultiva).

Correspondência com os nomes sugeridos na missão: `pix2depix_accounts` = `merchant` + `merchant_credential`; `pix2depix_charges` = `merchant_charge`; `pix2depix_withdrawals` = `merchant_withdrawal`; `pix2depix_splits` e `_split_destinations` = `merchant_charge_split` e `_destination`; `pix2depix_webhook_events` = `p2d_webhook_event`; `liquid_transactions` = `liquid_transaction`; `payment_settlements` = `merchant_settlement`; `payment_reconciliation_logs` = `p2d_reconciliation_log`. Não foram criadas `liquid_wallets`, `liquid_addresses` nem `liquid_asset_balances`: as carteiras dos usuários ficam no aparelho (não custodial) e o DePix do comerciante vai para a conta dele no provedor, então o servidor não tem carteiras nem saldos para guardar. `payment_providers` não foi criada porque cada provedor tem módulo próprio.

| Migração | Conteúdo |
|---|---|
| `001_init.sql` | Tabelas base e gatilho de auditoria |
| `002_withdrawal_fee.sql` | Valor ao provedor e taxa do provedor no saque |
| `003_drop_simulator.sql` | Remove a tabela do simulador |
| `004_fee_sponsor.sql` | Transação do saque e moedas do operador |
| `005_merchant.sql` | Comerciante, cobranças e saques do comerciante; moeda do operador também para saque do comerciante |
| `006_pix2depix_complete.sql` | Credenciais por ambiente (copia as existentes), split, liquidações, eventos de webhook, transações Liquid, reconciliação. Não apaga dados |
| `007_depixapp_complete.sql` | `operation.provider_txid`, `rejection_reasons`, `sandbox`; `depix_webhook_event` (deduplicação por `X-DePix-Event-Id`) |
| `008_depixapp_merchant.sql` | `depix_merchant`, `depix_merchant_credential`, `depix_checkout`, `depix_unmatched_payment` |
| `009_brswap.sql` | `brswap_order`: conversões pela BrSwap (ordem, estado, endereço de depósito, txids) |
| `010_pdvdepix_merchant.sql` | `pdv_merchant` (chave `at_` cifrada) e `pdv_deposit` (espelho das cobranças Pix da PDV DePix) |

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
  merchant ||--o{ merchant_credential : tem
  merchant_charge ||--o| merchant_charge_split : divide
  merchant_charge_split ||--o{ merchant_charge_split_destination : destina
  merchant_charge ||--o| merchant_settlement : liquida
  merchant ||--o{ p2d_webhook_event : recebe
  account ||--o| depix_merchant : ativa
  depix_merchant ||--o{ depix_merchant_credential : tem
  depix_merchant ||--o{ depix_checkout : cria
  depix_merchant ||--o{ depix_unmatched_payment : recebe
```

| Tabela | Colunas principais | Observações |
|---|---|---|
| `account` | `id`, `public_key` (única), `status` (`active`/`blocked`) | Sem nome, e-mail ou senha |
| `auth_challenge` | `nonce`, `public_key`, `expires_at` | Apagado ao usar |
| `session` | `token_hash`, `account_id`, `expires_at` | Só o hash do token |
| `operator` | `name`, `role`, `token_hash`, `active` | Papéis do painel |
| `operation` | `kind`, `status`, `amount_cents`, `payout_cents`, `deposit_cents`, `fee_cents`, `fee_address`, `tax_id_enc`, `tax_id_hmac`, `pix_key_enc`, `liquid_address`, `pix_code`, `provider_id`, `provider_status`, `provider_txid`, `rejection_reasons`, `sandbox`, `idempotency_key`, `request_hash`, `sponsor_txid`, `sponsor_hex` | Única por (conta, chave de idempotência); o limite diário conta só operações do mesmo modo (`sandbox`) |
| `audit_log` | `actor_type`, `actor_id`, `action`, `target_id`, `detail` | Gatilho recusa `UPDATE`, `DELETE`, `TRUNCATE` |
| `sponsor_utxo` | `outpoint`, `operation_id` ou `merchant_withdrawal_id`, `value_sats`, `reserved_until`, `spent_at`, `fee_sats` | Moedas do operador reservadas ou gastas; exatamente um dos dois alvos |
| `merchant` | `account_id` (única), `status`, `active_environment`, `default_split`, `max_charge_cents`, `daily_charge_cents` | As colunas antigas de chave ficam sem uso e vazias |
| `merchant_credential` | (`merchant_id`, `environment`), `api_key_enc`, `webhook_secret_enc`, id no provedor, plano, taxas, prazo, limites, webhook configurado no provedor | Chave e segredo cifrados; apagados ao remover |
| `merchant_charge` | `environment`, `status`, `amount_cents`, `fee_cents`, `net_cents`, `payer_name`, `payer_tax_masked`, `metadata`, `p2d_id`, `qr_code`, `expires_at`, `paid_at`, `settled_at`, `blockchain_txid`, `provider_updated_at`, `integrity_error` | Sem o CPF do pagador; única por (comerciante, chave de idempotência) |
| `merchant_charge_split`, `merchant_charge_split_destination` | situação, taxa do plano, txid, falha; endereço, `percent_bp` (centésimos de ponto percentual), valor recebido | Destinos imutáveis |
| `merchant_settlement` | `gross_cents`, `fee_cents`, `net_cents`, `settled_at`, `blockchain_txid` | Só cobranças liberadas e conferidas |
| `p2d_webhook_event` | `event_id` (único por comerciante), tipo, ambiente, objeto, situação, tentativas, erro | Sem corpo e sem dados pessoais |
| `liquid_transaction` | `txid`, finalidade (`settlement`, `split`, `sponsor`), situação, altura, confirmações | Só produção |
| `p2d_reconciliation_log` | tipo do achado, objeto, detalhe | Por exemplo, cobrança paga no provedor que o sistema não conhece |
| `depix_webhook_event` | `event_id`, `event`, `scope` (`individual` ou `merchant:<id>`), `received_at` | Gravado só depois de processar com sucesso |
| `depix_merchant`, `depix_merchant_credential` | conta, ambiente ativo; (`merchant_id`, `environment`), `api_key_enc`, `webhook_secret_enc`, id, nome e slug na DePix App, `callback_url` | Chave e segredo cifrados; apagados ao remover |
| `depix_checkout` | `environment`, `depix_id`, `status`, `payment_method`, `amount_cents`, `payer_tax_masked`, `payment_url`, `qr_code`, `depix`, `is_live`, datas, `blockchain_txid`, `rejection_reasons`, `failure_code` | Única por (comerciante, chave de idempotência); sem o CPF por extenso |
| `depix_unmatched_payment` | `depix_id`, `status`, `amount_cents`, `txid`, `vout`, `reason` | Evento `checkout.unmatched_payment` |
| `merchant_withdrawal` | `environment`, `status`, `amount_cents` ou `requested_depix_cents`, `depix_cents`, `fee_cents`, `payout_cents`, `pix_key_type`, `payee_tax_masked`, `p2d_id`, `deposit_address`, `end_to_end_id`, `paid_at`, `sponsor_txid` | Sem a chave Pix nem o CPF por extenso |

| Dado | Classe | Proteção | Retenção |
|---|---|---|---|
| Seed | Crítico | Nunca sai do dispositivo | Do usuário |
| CPF/CNPJ, chave Pix | Pessoal | AES-256-GCM; HMAC para limites; mascarado no painel | A definir |
| Chave e segredo do Pix2DePix e do DePix App (comerciante) | Credencial do comerciante | AES-256-GCM; nunca devolvidos | Até desconectar |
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

**Comerciante:** a situação é a do Pix2DePix, sem tradução, protegida contra respostas antigas e fora de ordem:

- uma resposta com `updatedAt` mais antiga que a já gravada é ignorada;
- só valem as transições da documentação (abaixo); uma resposta que voltaria a um estado anterior é ignorada e registrada no log;
- `paid_pending_settlement` **nunca** conta como liberado; só `settled` conferido gera registro de liquidação.

| Cobrança | Significado | Pode ir para |
|---|---|---|
| `creating` | Gravada aqui, aguardando o provedor | qualquer uma |
| `created`, `awaiting_payment` | Aguardando o Pix; o QR aparece só aqui | `paid_pending_settlement`, `expired`, `canceled`, `failed` |
| `canceled` | Cancelada; o QR ainda é pagável (exceção documentada) | `paid_pending_settlement` |
| `paid_pending_settlement` | Pago; retenção antifraude de 24 h. **Não liberar produto** | `settled`, `refunded` |
| `settled`, `expired`, `failed`, `refunded` | Finais | nenhuma |

| Saque | Significado | Pode ir para |
|---|---|---|
| `creating` | Gravado aqui, aguardando o provedor | qualquer um |
| `awaiting_deposit` | Aguardando o DePix no endereço do saque | `processing`, `paid`, `failed` |
| `processing` | DePix recebido, Pix a caminho | `paid`, `failed` |
| `paid`, `failed` | Finais. Em `failed` o DePix fica com o Pix2DePix e o suporte deles resolve | nenhuma |

| DePix App | Depósito | Saque |
|---|---|---|
| `pending` / `unsent` | `pending` | `pending` |
| `under_review`, `pending_pix2fa`, `will_refund`, `error` | `review` | `error` → `review` |
| `approved`, `delayed` / `sending` | `processing` | `processing` |
| `depix_sent` / `sent`, `confirmed` (sandbox) | `completed` | `completed` |
| `refunded` | `refunded` | `refunded` |
| `canceled` / `cancelled` | `canceled` | `canceled` |
| `expired` | `expired` | `expired` |

**Checkout do DePix App (comerciante):** situação do DePix App sem tradução: `creating` (só aqui), `pending`, `processing`, `approved`, `completed`, `cancelled`, `expired`, `failed` (recusa ao criar, só aqui). Só avança nessa ordem; `completed`, `cancelled`, `expired` e `failed` são finais.

## 10. API

Contrato completo: [openapi.yaml](openapi.yaml). Erros em `application/problem+json` (RFC 7807), com `code` estável.

| Método e caminho | Autenticação | Uso |
|---|---|---|
| `GET /health` | Nenhuma | API e banco disponíveis |
| `GET /v1/config` | Nenhuma | `{sandbox, pix}`: `sandbox` se a chave do DePix App é `sk_test_`; `pix` falso quando o servidor roda sem a chave (depósito e saque Pix desligados) |
| `POST /v1/auth/challenge` | Nenhuma | Pede desafio |
| `POST /v1/auth/session` | Nenhuma | Abre sessão |
| `DELETE /v1/auth/session` | Sessão | Encerra sessão |
| `POST /v1/deposits` | Sessão + `Idempotency-Key` | Cria depósito |
| `POST /v1/withdrawals` | Sessão + `Idempotency-Key` | Cria saque |
| `GET /v1/brswap/quote` | Sessão | Cotação da BrSwap (`amount`, `source_asset`, `destination_chain`, `destination_asset`) |
| `POST /v1/brswap/orders` | Sessão | Cria a conversão; `deposit_address` é para onde a carteira envia o ativo de origem |
| `GET /v1/brswap/orders`, `GET /v1/brswap/orders/{id}` | Sessão | Lista (até 50) e consulta; a consulta atualiza o estado pela BrSwap quando ela responde |
| `POST /v1/webhooks/brswap` | `X-BrSwap-Signature` | Atualiza a ordem a partir do corpo assinado |
| `GET /v1/merchant/pdvdepix`, `POST` e `DELETE .../credentials` | Sessão | Estado, conexão (conferida na PDV DePix) e remoção da chave `at_` |
| `GET` e `POST /v1/merchant/pdvdepix/enrollment` | Sessão | Matrícula da loja e o Pix da matrícula |
| `POST /v1/merchant/pdvdepix/deposits` | Sessão + `Idempotency-Key` (UUID) | Cria cobrança Pix |
| `GET /v1/merchant/pdvdepix/deposits`, `GET .../deposits/{id}` | Sessão | Lista e consulta, com o status atualizado na PDV DePix |
| `GET /v1/operations?limit&before` | Sessão | Histórico |
| `GET /v1/operations/:id` | Sessão | Uma operação |
| `POST /v1/withdrawals/:id/sponsor/reserve` | Sessão | Reserva L-BTC do operador |
| `POST /v1/withdrawals/:id/sponsor` | Sessão | Co-assina e transmite o saque |
| `POST /v1/webhooks/depixapp` | Assinatura `X-DePix-Signature` | Aviso do provedor |
| `GET /v1/merchant` | Sessão | Comerciante, ambiente ativo, contas por ambiente (sem segredos), configurações |
| `POST /v1/merchant/credentials` | Sessão | Conecta ou troca a chave de um ambiente (`live` ou `test`) |
| `DELETE /v1/merchant/credentials/:environment`, `DELETE /v1/merchant` | Sessão | Remove a chave de um ambiente ou de todos |
| `PUT /v1/merchant/environment` | Sessão | Escolhe o ambiente ativo |
| `POST /v1/merchant/account/refresh` | Sessão | Lê a conta de novo no provedor |
| `PUT /v1/merchant/settings` | Sessão | Limites próprios e split padrão |
| `POST /v1/merchant/webhook-test` | Sessão | Pede ao provedor um `charge.test` |
| `POST /v1/merchant/charges` | Sessão + `Idempotency-Key` | Cria cobrança, com split opcional |
| `GET /v1/merchant/charges?limit&before&status` | Sessão | Lista do ambiente ativo |
| `GET /v1/merchant/charges/:id` | Sessão | Uma cobrança, com split e liquidação |
| `POST /v1/merchant/charges/:id/cancel` | Sessão | Cancela cobrança não paga |
| `POST /v1/merchant/charges/:id/test-advance` | Sessão | Sandbox: simula pago, liberado, expirado, devolvido |
| `GET /v1/merchant/withdrawals/quote?amountCents` ou `?depixCents` | Sessão | Cota saque sem criar |
| `POST /v1/merchant/withdrawals` | Sessão + `Idempotency-Key` | Cria saque |
| `GET /v1/merchant/withdrawals?limit&before`, `GET /v1/merchant/withdrawals/:id` | Sessão | Saques |
| `POST /v1/merchant/withdrawals/:id/test-advance` | Sessão | Sandbox: simula depósito recebido, Pix pago ou falha |
| `POST /v1/merchant/withdrawals/:id/sponsor/reserve`, `POST /v1/merchant/withdrawals/:id/sponsor` | Sessão | Produção: taxa da rede paga pelo operador |
| `POST /v1/webhooks/pix2depix/:merchantId` | `X-P2D-Timestamp` + `X-P2D-Signature` | Evento do Pix2DePix (qualquer ambiente; o segredo que confere decide qual) |
| `GET /v1/admin/p2d/summary?environment&merchantId&from&to` | Operador | Totais, últimas movimentações, série de 30 dias |
| `GET /v1/admin/p2d/charges?environment&status&from&to&minCents&maxCents&q` | Operador | Tabela de cobranças (até 200) |
| `GET /v1/admin/p2d/withdrawals?environment&status` | Operador | Tabela de saques |
| `GET /v1/admin/p2d/events?status` | Operador | Eventos de webhook |
| `POST /v1/admin/p2d/events/:id/reprocess` | Operador `operator` | Reprocessa um evento |
| `GET /v1/admin/p2d/reconciliation` | Operador | Achados da reconciliação |
| `GET /v1/admin/operations?status` | Operador | Últimas 100, CPF mascarado |
| `GET /v1/admin/operations/:id/events` | Operador | Trilha da operação |
| `POST /v1/admin/accounts/:id/status` | Operador `operator` | Bloquear ou liberar, com motivo |
| `POST /v1/admin/reconcile` | Operador `operator` | Conciliar agora |
| `GET /v1/admin/audit` | Operador `auditor` | Últimos 200 registros |
| `GET /v1/admin/depixapp/account` | Operador | Modo, chave mascarada, `/api/me` e se o modo confere |
| `GET`, `POST /v1/admin/depixapp/verification` | Operador; `POST` só `operator` | Situação e pedido de verificação da conta |
| `GET /v1/admin/depixapp/webhook-logs`, `/:id` | Operador | 50 últimas entregas; detalhe com corpos |
| `GET /v1/admin/depixapp/tickets?limit&offset`, `GET /tickets/:id` | Operador | Tickets de suporte e mensagens |
| `POST /v1/admin/depixapp/tickets`, `/:id/messages`, `/:id/attachments`, `/:id/close`, `/:id/rating` | Operador `operator` | Abrir, responder, anexar, fechar, avaliar |
| `GET /v1/merchant/depixapp` | Sessão | Comerciante DePix App, ambiente ativo, contas por ambiente (sem segredos) |
| `POST /v1/merchant/depixapp/credentials`, `DELETE /credentials/:environment`, `PUT /environment` | Sessão | Conectar chave `sk_`, remover, trocar ambiente |
| `POST /v1/merchant/depixapp/callback`, `PATCH /profile` | Sessão | URL padrão de avisos (só o webhook desta conta) e perfil da loja |
| `POST /v1/merchant/depixapp/checkouts` | Sessão + `Idempotency-Key` | Checkout Pix ou DePix |
| `GET /v1/merchant/depixapp/checkouts?status`, `GET /checkouts/:id` | Sessão | Espelho, atualizado consultando até 5 abertos |
| `POST /v1/merchant/depixapp/checkouts/:id/simulate` | Sessão | Sandbox: simula o pagamento |
| `GET /v1/merchant/depixapp/unmatched` | Sessão | Pagamentos não casados |
| `GET`, `POST /v1/merchant/depixapp/products`, `GET`, `PATCH /products/:id`, `POST /products/:id/activate`, `/deactivate`, `POST /products/featured` | Sessão | Produtos e cobranças recorrentes |
| `POST /v1/webhooks/depixapp-merchant/:merchantId` | `X-DePix-Signature` com o segredo do comerciante | Evento de checkout do comerciante |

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
| `payer_velocity_limit`, `amount_out_of_range`, `validation_error`, `provider_refused` | 422 | Recusa do provedor |
| `provider_busy` | 503 + `Retry-After` | O DePix App pediu calma (429); tentar depois do tempo indicado |
| `sandbox` | 409 | Saque de teste: nada é pago na rede |
| `depixapp_<código>` | 400, 404, 409, 413, 422 ou 502 | Recusa do DePix App no painel ou na área do comerciante (por exemplo `depixapp_ticket_closed`, `depixapp_merchant_required`) |
| `environment_mismatch` | 400 | O DePix App informa outro ambiente para a chave |
| `sponsor_invalid_tx` | 422 | Transação do saque não confere; nada foi assinado |
| `provider_unavailable` | 503 | Provedor fora do ar; nada foi cobrado |
| `sponsor_unavailable` | 503 | Sem L-BTC livre, orçamento atingido ou Esplora fora do ar |
| `merchant_not_connected` | 409 | Área do comerciante sem conta conectada |
| `in_progress` | 409 | A mesma criação ainda está em andamento; repetir em segundos |
| `merchant_key_invalid` | 422 | Chave do Pix2DePix recusada; conectar de novo |
| `p2d_<código>` | 422 | Recusa do Pix2DePix, com a mensagem dele (por exemplo `p2d_provider_error`, `p2d_charge_not_cancelable`) |
| `merchant_provider_unavailable` | 503 | Pix2DePix fora do ar ou limite atingido; repetir com a mesma chave não duplica |
| `environment_not_connected` | 409 | Ambiente sem chave conectada |
| `sandbox_only` | 409 | Simulação pedida para item de produção |
| `merchant_limit`, `merchant_daily_limit` | 422 | Limites definidos pelo próprio comerciante |

## 11. Integrações com provedores

### 11.1 DePix App (pessoa física)

Fonte: documentação enviada pelo responsável em 2/12/2026 e https://depixapp.com/docs (relida em 4/12/2026). Código: `apps/api/src/depixapp.ts`.

| Uso interno | DePix App | Observação |
|---|---|---|
| Criar depósito | `POST /api/deposit` | Escopo `wallet_write`; `Idempotency-Key` = id da operação |
| Criar saque | `POST /api/withdraw` | Modo "você envia"; `refundAddress` = endereço da carteira |
| Situação | `GET /api/deposits/:id`, `GET /api/withdrawals/:id` | Escopo `wallet_read`; guarda `liquid_txid` e `rejection_reasons` |
| Webhook | `POST /v1/webhooks/depixapp` | `t=<unix>,v1=<HMAC-SHA256 de "t.corpo">`; `X-DePix-Event-Id` deduplica (até 6 tentativas do provedor) |
| Painel | `/api/me`, `/api/verification`, `/api/webhook-logs`, `/api/tickets` | Mesma chave; `webhook-logs` e `me` exigem perfil de comerciante e `merchant_read` |

Na resposta do saque, a API confere que `depositAmountInCents + fee_cents = totalDepositAmountInCents = valor pedido`; se não conferir, recusa. Sem a saída da taxa (`fee_cents` para `fee_address`, explícita, na mesma transação), **os fundos se perdem**.

Recusas que dependem do usuário viram 422 com mensagem; as que dependem da conta do operador (`key_limit_exceeded`, `account_limit_exceeded`, `insufficient_scope`, `first_withdraw_tax_number_mismatch`, 401, 503) viram 503 e ficam no log com código, limite (`details.limit`) e `request_id`, sem dados pessoais. `429 rate_limited` e `merchant_rate_limited` viram 503 `provider_busy` com o `Retry-After` do provedor. `409 idempotency_in_flight` é repetido até 3 vezes com a mesma chave, esperando o `retry_after` (no máximo 5 s).

**Sandbox (`sk_test_`):** depósito com Pix falso que não pode ser pago; saque com endereço `SANDBOX-LIQUID-ADDRESS-DO-NOT-PAY`, situação `confirmed` e às vezes sem campos de taxa. O sandbox não envia webhooks `deposit.*` nem `withdraw.*`: a conciliação atualiza.

**Taxas citadas pelo provedor:** depósito: 2% + R$ 0,99. Saque: 1% + R$ 1 até R$ 100, 2% acima. A própria documentação diz que são ilustrativas. A carteira mostra essa estimativa enquanto o usuário digita; o valor exato vem da resposta do provedor.

### 11.2 Limites do DePix App

| Limite documentado | Efeito |
|---|---|
| `wallet_*` descrito como depósito **pessoal** do dono da conta | Atender clientes exige autorização escrita |
| 2 depósitos e 2 saques por minuto, **por chave** (20 por IP) | Vale para todos os usuários juntos: o terceiro pedido no mesmo minuto recebe "tente de novo em N segundos". **Risco de escala** enquanto houver uma só chave do operador |
| 30 chamadas por minuto por conta | Conciliação limitada a 20 por ciclo |
| R$ 100 por transação e R$ 500 por dia por chave (padrão) | Ajustável ao criar a chave |
| Até o primeiro saque concluído, só para o CPF/CNPJ do primeiro depósito | Outro cliente recebe recusa |
| 2 QRs por CPF a cada 30 min | Mensagem própria na tela |
| Retenção de até 14 dias conforme o nível da conta | Não prometer depósito instantâneo |

### 11.2.1 DePix App para comerciantes

Cada comerciante conecta a **própria** chave `sk_live_` ou `sk_test_` com `merchant_read` e `merchant_write`, e opcionalmente o Webhook Secret (em "Meu Negócio" no painel da DePix App; a API deles não fornece esse segredo). Limite do provedor: 30 chamadas por minuto por chave nas rotas de comerciante; `PATCH /api/merchants/me` avisa o dono por e-mail e aceita 10 por minuto. Valores de 500 a 600.000 centavos. Na trilha DePix, o pedido só deve ser liberado por `amount_received` e com `is_live` verdadeiro. A carteira exige a URL de avisos em `https`.

### 11.3 Diferença de custódia entre os dois

No DePix App, cada depósito informa o endereço da carteira do usuário. Na cobrança comum do Pix2DePix não há endereço por cobrança: o DePix vai para o endereço padrão da conta. Por isso o Pix2DePix só é usado com a conta **do próprio comerciante**, recebendo para ele mesmo; usar uma conta do operador para atender pessoas físicas tornaria o sistema custodial.

### 11.4 Pix2DePix (área do comerciante)

Fonte: [documentação](https://www.pix2depix.com/docs) (início, quickstart, referência, status, webhooks, split, saque, boas práticas, erros e OpenAPI), lida em 2 e 3/12/2026. Código: `apps/api/src/pix2depix.ts`, `merchant.ts`, `p2d-events.ts`.

| Uso interno | Pix2DePix | Observação |
|---|---|---|
| Conferir a chave | `GET /v1/account` | O ambiente da resposta precisa ser o da chave; guarda id, plano, taxa, parcela fixa, prazo, limites e o webhook configurado lá. O e-mail não é guardado |
| Cobrar | `POST /v1/charges` | `externalId` e `Idempotency-Key` = nosso id |
| Cobrar com split | `POST /v1/split-charges` | Mesmas regras; taxa do plano + 1 ponto percentual |
| Listar | `GET /v1/charges?externalId&status&limit` | Recupera criação sem resposta; reconciliação dos pagos |
| Situação | `GET /v1/charges/:id`, `GET /v1/withdrawals/:id` | A verdade; o webhook é só aviso |
| Cancelar | `POST /v1/charges/:id/cancel` | O QR continua pagável no banco |
| Cotar e sacar | `GET /v1/withdrawals/quote`, `POST /v1/withdrawals` | `amountInCents` ou `depixAmountInCents`; a API exige `deposit.amountInCents = depixInCents = payout + taxa` |
| Sandbox | `POST /v1/test/charges/:id/advance`, `POST /v1/test/withdrawals/:id/advance` | Só com chave `p2d_test_` |
| Teste de webhook | `POST /v1/webhooks/test` | O provedor envia um `charge.test` |

**Cliente HTTP:**
- tempo limite configurável (`P2D_TIMEOUT_MS`);
- novas tentativas conforme o guia de erros: `*_processing` após 1 s (até 3 vezes), `429` após o `Retry-After` (até 2) e `5xx`/rede com espera crescente, só em leituras e criações com chave de idempotência;
- ritmo por chave (`P2D_RATE_LIMIT_PER_MINUTE`, padrão 100);
- logs com método, caminho, situação HTTP, código e `requestId` do provedor, sem corpo e sem parâmetros.

**Diferenças em relação ao DePix App:**
- A criação é idempotente no provedor. Por isso, depois de uma falha de rede, a API repete a criação com o mesmo `externalId` (após 30 s) em vez de marcar como falha. A conciliação encontra, pelo `externalId`, o que foi criado sem resposta; após 5 min sem nada, marca `failed` com `not_created`.
- O saque não exige saída de taxa do provedor: basta o valor exato no endereço do saque. Enviar a menos deixa o saque parado; enviar a mais não aumenta o Pix.
- Retenção antifraude de 24 h entre pago e liberado.

| Limite ou taxa documentado | Valor |
|---|---|
| Cobrança | R$ 10 a R$ 5.000; plano (exemplo: 1,99%) + R$ 0,99 fixos |
| Split | 2 a 10 destinos, percentuais com até 2 casas somando 100; centavo da sobra vai para a maior fração cortada |
| Saque | R$ 10 a R$ 6.000 no Pix; R$ 3 fixos abaixo de R$ 100, percentual acima (3% no exemplo; os termos citam 2% acima de R$ 2.000) |
| Metadados | Até 20 chaves; valores até 500 caracteres |
| Webhook | Pelo menos uma entrega, novas tentativas por até 24 h, timeout de 10 s; segredo e URL diferentes por ambiente |
| Termos | "Uma conta por pessoa"; nada sobre revenda ou uso por terceiros |

### 11.4.2 PDV DePix (área do comerciante)

Cada comerciante conecta a **própria** chave da PDV DePix (`at_<prefixo>_<segredo>`, escopo `depix:deposit`), conferida com `GET /enrollment` antes de ser guardada cifrada. Antes de cobrar, a loja precisa de matrícula: um Pix pago pela conta do lojista (`POST /enrollment`); sem ela a PDV DePix responde 403 `enrollment_required`, que aqui vira 409. As cobranças são criadas com `POST /deposits` e o `Idempotency-Key` (UUID) da carteira; o espelho nunca volta de status. `PROCESSING` já significa Pix pago; `COMPLETED` é o DePix liquidado na Liquid, o que pode levar até 24 h se a Eulen reter o depósito.

O DePix vai para a carteira da loja cadastrada no painel da PDV DePix. O campo `depositAddress` existe na especificação mas não é descrito, por isso não é usado: a tela mostra o endereço fixo desta carteira para o comerciante cadastrar lá.

Fora desta entrega: webhook (a especificação diz só que é assinado com HMAC, sem cabeçalho nem formato), saques e sandbox (a PDV DePix não tem ambiente de teste).

### 11.5 Guia do sandbox

1. No painel do Pix2DePix, aba API > Teste: gere uma chave `p2d_test_` e copie o segredo do webhook (aparece uma vez).
2. Na carteira: Área do comerciante > Conectar, ambiente Sandbox, cole a chave e o segredo.
3. Em Conta e configurações, copie o endereço desta carteira e cadastre como endereço DePix padrão da conta; copie a URL do webhook e cadastre na aba Teste do painel deles. Use "Testar webhook".
4. Crie uma cobrança e use os botões de simulação: pagamento, liberação, expiração, devolução. Nos saques, simule o DePix recebido e o Pix pago ou com falha.
5. Para conferir o sandbox real sem a interface, rode na pasta do projeto:

```powershell
$env:P2D_SANDBOX_KEY = 'p2d_test_SUA_CHAVE'; npm run p2d:sandbox
```

O verificador recusa chaves de produção antes de qualquer chamada e mostra cada passo como OK ou FAIL.

### 11.6 Guia de produção

1. Termine o guia do sandbox sem falhas.
2. No painel do Pix2DePix, aba API > Produção: gere a chave `p2d_live_` e o segredo (diferente do de teste). Cadastre como endereço DePix padrão da conta de produção o endereço que a carteira mostra em Conta e configurações (índice 0, sempre o mesmo). É o destino das cobranças sem split e é exigido para `merchantFeeBps`; com outro endereço, o DePix liberado não aparece nesta carteira. O Pix2DePix não informa esse endereço pela API, então o sistema não consegue conferir o cadastro.
3. Na carteira: Conta e configurações > Conectar Produção; cadastre a URL do webhook na aba Produção do painel deles.
4. Escolha Produção como ambiente ativo. Defina limites próprios, se quiser.
5. Faça uma cobrança real de R$ 10,00 e acompanhe até "Liberado" (24 h). Faça um saque mínimo e confira no explorador a transação e o EndToEndId.

### 11.7 Guia de webhooks

- **URL:** `https://<api>/v1/webhooks/pix2depix/<id do comerciante>`, a mesma nos dois ambientes; o segredo que confere a assinatura define o ambiente, e o ambiente do corpo precisa ser o mesmo.
- **Conferências:** `v1=` + HMAC-SHA256 de `timestamp.corpo bruto`, comparação em tempo constante, no máximo 300 s de diferença no relógio, `X-P2D-Event-Id` igual ao id do corpo.
- **Limite por IP:** não se aplica a esta rota nem à do DePix App; rajadas do provedor não recebem 429.
- **Fila:** o evento é gravado (único por comerciante e id) e respondido com 200 na hora. O processamento lê a cobrança ou o saque no provedor. Falha gera nova tentativa em 30 s, 1 min, 2 min, e assim por diante, até 1 h; depois de 8 tentativas, `failed`. O operador pode reprocessar pelo painel.
- **Ignorados, com 200:** `charge.test`, `product.paid`, tipos desconhecidos e objetos que o sistema não criou (estes vão para a reconciliação).

### 11.8 Solução de problemas (Pix2DePix)

| Sintoma | Causa provável | O que fazer |
|---|---|---|
| `merchant_key_invalid` | Chave revogada ou trocada | Conectar de novo no ambiente certo |
| 401 nos webhooks | Segredo diferente, ambiente trocado ou relógio do servidor fora de hora | Conferir o segredo da aba certa e o NTP do servidor |
| Cobrança parada em "Criando" | Resposta perdida | A reconciliação resolve em até 5 min; repetir com a mesma chave também |
| `integrityError` na cobrança | O provedor devolveu outro valor, ambiente ou id | Não liberar produto; abrir suporte com o `requestId` do log |
| Evento `failed` no painel | Provedor fora do ar ou objeto inexistente | Ver o erro e reprocessar |
| Liquidação `not_found` na Liquid | txid ainda não propagado ou inválido | Esperar alguns minutos; persistindo, abrir suporte |
| `p2d_charge_processing` repetido | Criação concorrente no provedor | Repetir em segundos, com a mesma chave |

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

O mesmo serviço paga a taxa da rede dos **saques do comerciante** (Pix2DePix) em produção. Nesse caso a conferência exige a saída para o endereço do saque e não há saída de taxa do provedor. Saques do sandbox não são pagos pelo operador: nada é enviado na rede.

**Limitações:**

- O saldo do operador é público.
- A carteira do operador precisa ser sincronizada antes de assinar; a API sincroniza ao iniciar e de novo no primeiro uso, se falhar. Todo acesso ao `ESPLORA_URL` passa por `esplora.ts`: 15 s por requisição, 60 s por sincronização, pausa pelo `Retry-After` em 429/503 e espera crescente (2 s, 4 s, 8 s… até 5 min, ±20%) em 5xx e falha de rede. Durante a pausa, o pedido de taxa responde 503 `sponsor_unavailable` sem consultar o Esplora.
- Envios comuns não são patrocinados.

## 13. Carteira (front-end)

| Tema | Como funciona |
|---|---|
| Seed | 12 palavras BIP39; criação pede confirmação das palavras |
| Armazenamento | `localStorage` `depix-wallet`: seed cifrada com PBKDF2-SHA256 (600.000 iterações) + AES-256-GCM |
| Senha esquecida | Só com as 12 palavras; o app avisa antes de apagar |
| Endereços | Confidenciais (`lq1…`), descriptor `wpkh` + SLIP-77 |
| Conversão | Tela Converter: DePiX ou USDt Liquid para USDT em Polygon, Ethereum ou BNB Chain, pela BrSwap. A carteira envia exatamente o valor do `deposit_address` com o mesmo fluxo de revisão e assinatura do envio comum; o estado é consultado a cada 15 s |
| Sincronização | Esplora a cada 2 min, 5 consultas em paralelo, 60 s no máximo; lista Pix a cada 30 s. Se falhar, nova tentativa em 10 s, 20 s, 40 s, 80 s (±20%, nunca antes do `Retry-After`); após 5 falhas seguidas para e mostra "Tentar de novo". Um 429 ou 503 pausa todos os pedidos àquele Esplora até o fim do `Retry-After`; um erro de rede (como um 429 sem CORS, que o navegador não deixa ler) pausa por 30 s. Com mais de um Esplora, a mesma sincronização passa ao próximo na hora e a seguinte começa pelo que respondeu por último |
| Esplora | A carteira consulta o próprio domínio (`/esplora/`) e o nginx da imagem repassa ao `ESPLORA_UPSTREAM` (padrão `https://liquid.network/api`), sem cookies nem o IP de quem visita. Transações (`/tx/<txid>/raw` e `/hex`) e cabeçalhos de bloco não mudam e ficam 7 dias em cache (até 100 MB); o resto vai sempre ao Esplora. O `Vary` do Esplora é ignorado no cache, porque nenhum cabeçalho do visitante sobe. Limite de 20 pedidos por segundo por visitante, com rajada de 200, e de 50 por segundo no total (rajada de 1000); acima disso, 429. O visitante é o IP real: o nginx só aceita o `X-Forwarded-For` de endereços privados (o proxy da frente) e das faixas da Cloudflare (`real_ip_recursive`), então um cabeçalho inventado, mesmo indo direto ao servidor sem a Cloudflare, não muda a conta. Os números estão em `scripts/csp.mjs`. O endereço é resolvido na primeira sincronização: abrir a carteira não precisa de rede |
| Endereço do comerciante | Índice 0 da carteira, sempre o mesmo; mostrado com Copiar na conta e no guia para cadastrar como endereço padrão no Pix2DePix |
| Pagamento de saque | Guardado em `localStorage` `depix-paid:<id>`; "Transmitir de novo" reenvia a mesma transação |
| Valores | Inteiros (`bigint`), nunca ponto flutuante |
| CSP | Só scripts próprios por hash, `wasm-unsafe-eval`, conexões só ao próprio domínio (inclusive `/esplora/`) e à API, `frame-ancestors 'none'`, `form-action 'none'` |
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
| **I** Esplora associa endereços ao IP | A carteira consulta pelo próprio domínio: o Esplora vê o IP do servidor, não o de quem usa | O servidor e o Esplora ainda veem quais endereços são consultados; um Esplora próprio (`ESPLORA_UPSTREAM`, `ESPLORA_URL`) resolve |
| **E** Usuário tenta desviar L-BTC do operador | Conferência antes de assinar, custo máximo, orçamento diário | Perda limitada à taxa máxima por saque |
| **I** Seed do operador vaza | Variável de ambiente; saldo pequeno | Perde-se o L-BTC guardado nela |
| **D** Abuso | Limites por IP (fora os webhooks, que exigem assinatura válida), conta e CPF | Sem WAF; webhooks com assinatura inválida ainda chegam a verificar o HMAC |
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
| `WEBHOOK_SECRET` | Com `DEPIX_API_KEY` | | Webhook Secret do DePix App; obrigatório quando há chave. Sem ele, o webhook da DePix App responde 503 |
| `BRSWAP_API_URL` | Não | `https://brswap.me/api/v1` | API de parceiros da BrSwap (conversões para outras redes) |
| `BRSWAP_API_KEY` | Não | | `X-API-Key` da conta de parceiro; sem ela (ou sem o secret) as rotas `/v1/brswap` respondem 503. Vazia conta como ausente, que é o que o `docker-compose.yml` repassa quando a variável não está no `.env` |
| `BRSWAP_API_SECRET` | Não | | `X-API-Secret` da conta de parceiro, também a chave do webhook `X-BrSwap-Signature` |
| `PDV_API_URL` | Não | `https://pdvdepix.app` | API de parceiros da PDV DePix (área do comerciante); a chave é de cada comerciante, não do servidor |
| `DEPIX_API_KEY` | Não | | `sk_live_…` (produção) ou `sk_test_…` (sandbox, nada é pago) com `wallet_read` e `wallet_write`; para o painel mostrar conta e logs, também `merchant_read`. Sem ela a API sobe com depósito e saque Pix da pessoa física desligados (503 `pix_unavailable`); o resto funciona |
| `WEB_ORIGIN` | Sim | | `https://` da carteira (CORS) |
| `OPERATOR_MNEMONIC` | Sim | | 12 palavras só para pagar taxas da rede |
| `DEPIX_API_URL` | Não | `https://api.depixapp.com` | |
| `ESPLORA_URL` | Não | `https://liquid.network/api` | Usado pela API (operador e monitoramento). Pode ser interno (`http://esplora:…`) |
| `P2D_API_URL` | Não | `https://apiv2.pix2depix.com` | Só HTTPS. Substitui `PIX2DEPIX_API_URL` |
| `P2D_TIMEOUT_MS` | Não | 12000 | Tempo limite por chamada ao Pix2DePix |
| `P2D_RATE_LIMIT_PER_MINUTE` | Não | 100 | Chamadas por minuto por chave de comerciante |
| `SPONSOR_MAX_FEE_SATS` | Não | 500 | Custo máximo por saque |
| `SPONSOR_DAILY_SATS` | Não | 100000 | Orçamento diário |
| `PORT` | Não | 3001 | |
| `TRUST_PROXY` | Não | 0 | Número de proxies na frente (1 no Docker) |
| `LOG_LEVEL` | Não | `log` | `debug`, `log`, `warn`, `error`, `fatal` |
| `RATE_LIMIT_PER_MINUTE` | Não | 120 | Por IP; não vale para `/v1/webhooks/*` |
| `MIN_CENTS` / `MAX_CENTS` | Não | 500 / 600000 | Por operação |
| `DAILY_CENTS` | Não | 600000 | Por CPF, por dia e por tipo |
| `HOURLY_OPERATION_LIMIT` | Não | 10 | Por conta |
| `RECONCILE_SECONDS` | Não | 60 | |

A API não inicia se alguma variável for inválida, e a mensagem cita só o nome da variável, nunca o valor.

A missão sugeria `P2D_API_KEY`, `P2D_WEBHOOK_SECRET` e `P2D_ENVIRONMENT`. Elas não existem: cada comerciante conecta a própria conta, com chave e segredo por ambiente guardados cifrados no banco e o ambiente ativo escolhido na interface. Uma chave global faria o operador receber o dinheiro de todos, o que tornaria o sistema custodial ([seção 11.3](#113-diferença-de-custódia-entre-os-dois)).

### 15.2 Carteira (no build)

| Variável | Obrigatória | Uso |
|---|---|---|
| `NEXT_PUBLIC_API_URL` | Sim, `https://` | Endereço da API; entra na CSP |
| `NEXT_PUBLIC_ESPLORA_URL` | Não | Esplora que o navegador consulta: caminho no próprio domínio ou URL, ou lista separada por vírgulas tentada em ordem; padrão `/esplora` (o repasse do nginx da carteira). Entra no código e na CSP no build: trocar exige novo build. Um Esplora em outro domínio precisa ser público, HTTPS e expor o cabeçalho `Retry-After` por CORS (`Access-Control-Expose-Headers`) |
| `ESPLORA_UPSTREAM` | Não, `https://` | Para onde o nginx da carteira repassa `/esplora/`; padrão `https://liquid.network/api`. Entra no `nginx.conf` no build. O nome é resolvido pelo DNS do Docker (`127.0.0.11`), que só existe na rede do compose |

Gerar uma chave:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## 16. Implantação

Requer Docker e dois domínios com HTTPS (carteira e API). A chave `sk_live_` do DePix App é opcional: sem ela, depósito e saque Pix da pessoa física ficam desligados e o resto funciona.

1. Gere `DATA_KEY`, `HMAC_KEY` e 12 palavras novas para `OPERATOR_MNEMONIC`; guarde em cofre.
2. Defina no servidor: `DB_PASSWORD`, `DATA_KEY`, `HMAC_KEY`, `OPERATOR_MNEMONIC`, `WEB_ORIGIN` e `API_URL`. Com a chave do DePix App, também `DEPIX_API_KEY` e `WEBHOOK_SECRET`; sem ela, deixe as duas **vazias** (`DEPIX_API_KEY=`): qualquer outro texto, como um marcador `PREENCHER`, é recusado e a API não sobe. Opcionais, com os padrões da [seção 15](#15-configuração): `ESPLORA_URL`, `P2D_API_URL`, `P2D_TIMEOUT_MS`, `P2D_RATE_LIMIT_PER_MINUTE`, `SPONSOR_MAX_FEE_SATS`, `SPONSOR_DAILY_SATS`, `RATE_LIMIT_PER_MINUTE` (API) e `ESPLORA_UPSTREAM` (build da carteira). Com Esplora próprio, use o endereço interno em `ESPLORA_URL` e o HTTPS em `ESPLORA_UPSTREAM`: a carteira continua consultando só o próprio domínio. `NEXT_PUBLIC_ESPLORA_URL` fica no padrão `/esplora`.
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

**CI** (`.github/workflows/ci.yml`): `npm ci`, `npm audit --audit-level=high`, testes com PostgreSQL 17 e build; um segundo job monta as duas imagens Docker com `NEXT_PUBLIC_ESPLORA_URL` de exemplo e confere que ele entrou na CSP. O build da imagem da carteira roda `nginx -t`: uma configuração inválida não vira imagem.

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
| `sponsor unavailable` | Sem moeda livre (abastecer), orçamento diário atingido ou Esplora fora do ar. `esplora paused for N s` indica 429/503: o portão espera sozinho; se for frequente, use Esplora próprio |
| Carteira mostra "Não foi possível consultar a rede Liquid" com "Tentar de novo" | A carteira não conseguiu consultar `/esplora/` 5 vezes seguidas: 429 do limite por visitante do nginx ou do Esplora de cima, ou 502/504 com ele fora do ar. O botão tenta de novo; se for frequente, aponte `ESPLORA_UPSTREAM` para um Esplora próprio |
| `/esplora/` responde 502 ou 504 | O nginx da carteira não alcançou o `ESPLORA_UPSTREAM`. No servidor: `curl https://liquid.network/api/blocks/tip/hash` e `docker compose logs web` |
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
| Evento de webhook `failed` | Painel > Pix2DePix > Eventos: ler o erro e reprocessar |
| Achado `unknown_remote_charge` | Cobrança paga no provedor sem registro aqui (criada fora do sistema). Conferir com o comerciante |
| `integrity_error` em cobrança | Ver [11.8](#118-solução-de-problemas-pix2depix) |
| Usuários recebem "Muitos pedidos ao provedor agora" | Limite de 2 depósitos ou saques por minuto da chave do operador. Painel > Conta DePix App > Suporte para pedir aumento |
| Painel mostra "modo diferente do prefixo da chave" | A chave configurada não é do ambiente esperado: conferir `DEPIX_API_KEY` |
| Faixa "Modo de teste" na carteira em produção | `DEPIX_API_KEY` está com `sk_test_`: trocar pela `sk_live_` e reiniciar |
| Comerciante DePix App sem atualizações | Conferir em Conta se a URL padrão de avisos é a desta conta e se o Webhook Secret foi informado; abrir a lista de cobranças força a consulta |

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

| Arquivo | Execuções | Cobre |
|---|---|---|
| `apps/api/test/domain.test.ts` | 35 | CPF/CNPJ, chave Pix, endereço, cifragem, situações, configuração (inclusive `sk_test_` e o Esplora padrão) |
| `apps/api/test/brswap.test.ts` | 9 | Cliente da BrSwap (cotação, ordem, estado, erros, contrato) e assinatura do webhook (janela de 5 min) |
| `apps/api/test/brswap-routes.test.ts` | 5 | Rotas da conversão com Postgres embutido (PGlite) e BrSwap falsa: sessão, isolamento entre contas, recusa de destino, webhook assinado e não assinado |
| `apps/api/test/pdvdepix.test.ts` | 5 | Cliente da PDV DePix: chave Bearer, `Idempotency-Key`, matrícula, transação, erros e resposta fora do contrato |
| `apps/api/test/pdv-merchant.test.ts` | 5 | Rotas com PGlite e PDV DePix falsa: chave recusada não é guardada, guardada cifrada, idempotência, matrícula exigida, isolamento entre contas, status que não volta |
| `apps/api/test/no-pix.test.ts` | 5 | API sem `DEPIX_API_KEY`: sobe, `/v1/config` com `pix: false`, depósito e saque em 503 sem gravar nada, webhook da DePix App em 503 mesmo com o segredo e assinatura válida, painel DePix App em 503 `not_configured` em todas as rotas |
| `apps/api/test/api.test.ts` | 45 | Login, depósito, saque, limites, idempotência, concorrência, webhook (deduplicação, reenvio após falha, txid e motivos), `provider_busy`, conciliação, painel, auditoria |
| `apps/api/test/depixapp.test.ts` | 32 | Contrato do DePix App, erros, `idempotency_in_flight`, 429, assinatura do webhook |
| `apps/api/test/sandbox.test.ts` | 6 | Sandbox da pessoa física: modo pela chave, `/v1/config`, marcação, saque nunca pago, limite separado, `confirmed` |
| `apps/api/test/admin-depixapp.test.ts` | 9 | Painel: chave mascarada, verificação, logs, `Retry-After`, tickets completos, validação antes do provedor, papéis, limite de corpo |
| `apps/api/test/merchant-depix.test.ts` | 20 | Comerciante via DePix App: conexão, ambiente, callback, checkouts Pix e DePix, idempotência, simulação, isolamento, 429, webhook (assinatura, deduplicação, não casados, entrega real), produtos, cobranças, perfil, CORS |
| `apps/api/test/sponsor.test.ts` | 14 | Reserva, co-assinatura, pagamento único, tentativas de fraude, orçamento, leitor de transações |
| `apps/api/test/merchant.test.ts` | 49 | Os 23 cenários da missão Pix2DePix (abaixo) |
| `apps/api/test/ratelimit.test.ts` | 3 | Webhooks do DePix App e do Pix2DePix fora do limite por IP; demais rotas limitadas |
| `apps/api/test/esplora.test.ts` | 5 | 429 pausa pelo `Retry-After` sem nova requisição, tempo limite, scan da LWK para no primeiro 429, espera crescente, carteira do operador usa o `ESPLORA_URL` |
| `apps/web/test/lib.test.ts` | 8 | Cofre, chave de login, valores, restauração, taxa estimada do DePix App |
| `apps/web/test/wallet.test.ts` | 16 | Montagem e assinatura de saque, taxa explícita, troco do operador, endereço não confidencial, endereço fixo do comerciante |
| `apps/web/test/sync.test.ts` | 11 | Sincronização contra Esplora em 429: erro tratado com `Retry-After`, poucas requisições, nada durante a pausa; espera entre tentativas; com dois Esploras, o ilegível é deixado na mesma sincronização e fica em pausa, e com todos recusando vale a menor pausa; o padrão é `/esplora`, consultado no próprio domínio da página |
| `apps/web/test/csp.test.ts` | 8 | `nginx.conf` gerado: CSP só com o próprio domínio e a API, sem Blockstream; `/esplora/` repassado à `liquid.network`; `ESPLORA_UPSTREAM` só HTTPS; Esplora de outro domínio (inclusive `//host`) entra na CSP; visitante pelo IP real (realip só do proxy local e da Cloudflare); teto geral; `Vary` ignorado no cache |
| `apps/web/test/convert.test.ts` | 3 | Conversão exata de valores decimais em unidades base |

Contagens da última rodada (9/12/2026): **247 na API e 46 na carteira, todos passando** (rodados na VPS, em containers isolados da produção). `npm audit` sem vulnerabilidades (última verificação em 4/12/2026).

**Demo local** (`npm run demo`, [README](../README.md#demo-local)): API e carteira reais com os simuladores dos testes (inclusive o da DePix App, `test/fake-depixapp.ts`) e PGlite, sem chave nem rede. Conferido na tela em 4/12/2026: aba Conta DePix App e suporte (chave mascarada, verificação, ticket aberto e listado) e comerciante DePix App no sandbox (conexão com `sk_test_good`, cobrança Pix de R$ 49,90 simulada até Concluído, cobrança mensal com multa de 2% e juros de 1% e link `/c/prd_…`). Conferido em clone limpo (`npm ci` + `npm run demo`). Com `DEMO_ESPLORA_429=30`, a carteira saiu de "Sincronizando…", mostrou o erro com a próxima tentativa respeitando o `Retry-After`, parou após o limite com "Tentar de novo" e fez 20 requisições ao todo (4 rodadas de 5 em paralelo), sem laço.

Com `DEMO_DEPIX_API_KEY=sk_test_...`, a demo troca o simulador da DePix App pelo sandbox real (`api.depixapp.com`, nada é pago): depósito, saque, painel e comerciante usam o provedor de verdade; Pix2DePix, Esplora e banco seguem simulados. Qualquer chave que não seja `sk_test_` é recusada antes de subir a API. O webhook da DePix App não alcança o computador local; a situação vem do reconciliador (60 s). Ainda não executado com uma chave real.

**Relatório dos 23 cenários do Pix2DePix** (`merchant.test.ts`, contra o simulador do provedor):

| # | Cenário | Resultado |
|---|---|---|
| 1 | Autenticação: chave recusada, chave do ambiente errado | Passou |
| 2 | Consulta da conta, sem segredos na resposta nem no banco | Passou |
| 3, 4, 5 | Criação, QR, copia e cola, nome, metadados, `externalId` | Passou |
| 6 | Idempotência: cliques repetidos, concorrência, resposta perdida, `charge_processing`, `429` | Passou |
| 7, 8, 9 | Pagamento simulado, `paid_pending_settlement` sem liquidação, `settled` com liquidação; divergência de valor | Passou |
| 10, 11 | Webhook válido processado pela fila; assinatura, ambiente e id inválidos | Passou |
| 12, 13 | Replay (timestamp antigo) e evento duplicado | Passou |
| 14 | Evento atrasado não faz a cobrança voltar | Passou |
| 15, 16, 17 | Expiração final, cancelamento (e QR cancelado pago), devolução | Passou |
| 18 | Split: 6 regras de validação, distribuição e txid | Passou |
| 19 | Saque: cotação nos dois modos, criação por DePix, pago com EndToEndId, taxa paga pelo operador em produção | Passou |
| 20 | Reconciliação: criação perdida, mudança remota, cobrança desconhecida | Passou |
| 21 | Consulta na Liquid: `not_found` e confirmado com 3 confirmações | Passou |
| 22 | Painel: totais por ambiente, filtros, máscara, papéis | Passou |
| 23 | Isolamento: teste invisível em produção, remoção de credencial | Passou |

**Conferência na tela** (3/12/2026), com a API compilada e simuladores locais dos provedores: conexão no sandbox, conta, cobrança simples e com split (R$ 581,47 e R$ 387,64 de um líquido de R$ 969,11, igual ao exemplo da documentação do provedor), pagamento e liberação simulados, saque por valor em DePix até "Pago" e painel com totais, gráfico e tabela. Nenhum erro no console.

**Como os testes evitam a rede:** transações Liquid reais são montadas e assinadas offline, a partir de transações inventadas com saídas explícitas. Um Esplora local usa um cabeçalho de bloco real (`test/fixtures/liquid-tip.json`). O DePix App é imitado por `test/fake-provider.ts` (depósito e saque) e `test/fake-depixapp.ts` (conta, verificação, logs, tickets, checkouts, produtos, perfil e entrega de webhook assinado); o Pix2DePix, por `test/fake-pix2depix.ts`, que segue a documentação (ambientes, avanço do sandbox, split, filtros). Ambos só existem nos testes.

**Não verificado:**

- chamadas às APIs reais do DePix App e do Pix2DePix, inclusive os sandboxes reais (o verificador `npm run p2d:sandbox` está pronto, falta a chave). Os formatos do DePix App para checkouts, produtos, tickets e logs seguem a documentação pública, que não detalha o corpo de sucesso de `POST /api/verification` nem como obter o Webhook Secret pela API;
- transmissão na rede principal;
- um saque real de ponta a ponta;
- Docker em execução nesta máquina (sem daemon; `docker compose config` conferido, imagens montadas no CI);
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
| 08 | ~~Carteira e DePix App só em produção~~ Substituído pelo ADR-23 em 4/12/2026 | Modo de teste | |
| 09 | LWK (WASM) na carteira e na API | Implementar do zero | Biblioteca em versão 0.x |
| 10 | O operador paga a taxa da rede dos saques na transação do usuário ([seção 12](#12-taxa-da-rede-paga-pelo-operador)) | Enviar L-BTC ao usuário; usuário comprar L-BTC | Saldo do operador público; seed quente na API |
| 11 | Seed cifrada por senha no navegador | Passkey | Navegador comprometido expõe a seed ao desbloquear |
| 12 | A transação de cada saque é guardada no servidor e reenviada igual | Só no navegador | Nenhum |
| 13 | Pix2DePix só com a conta do próprio comerciante; chave cifrada no servidor | Conta do operador para todos | Comerciante precisa ter conta no Pix2DePix |
| 14 | No Pix2DePix, repetir a criação após falha de rede (mesmo `externalId`) em vez de falhar | Mesma regra do ADR-04 | Depende da idempotência do provedor, que a documentação garante |
| 15 | Comerciante usa a mesma carteira e o mesmo login, ativando a área com a chave | Cadastro separado | Uma conta só por carteira |
| 16 | Área do comerciante aceita sandbox (`p2d_test_`) ao lado de produção, isolados por ambiente | Só produção | Nenhum dinheiro no sandbox; a interface sinaliza o ambiente |
| 17 | Webhook do Pix2DePix grava e responde na hora; uma fila no próprio PostgreSQL processa | Processar na requisição; fila externa | Sem serviço extra; com várias instâncias, `SKIP` por reserva de tempo |
| 18 | Liberação só com `settled` conferido (valor, ambiente, `externalId`) | Confiar na situação | Divergência fica visível e bloqueia a contagem |
| 19 | Monitoramento Liquid só de existência e profundidade | Conferir valores | Valores são confidenciais na Liquid |
| 20 | Um portão por Esplora que embrulha o `fetch` global (a LWK não aceita cliente HTTP próprio): pausa pelo `Retry-After`, tempo limite, e pedidos de um scan abandonado não chegam à rede | Limite só no intervalo entre sincronizações | O portão depende de a LWK usar o `fetch` global, conferido na 0.20 |
| 21 | Webhooks fora do limite por IP (`@SkipThrottle`) | Limite maior só para eles | Rajada com assinatura inválida custa uma verificação HMAC cada |
| 22 | Demo com PGlite embutido e simuladores dos testes | Exigir Docker ou PostgreSQL | PGlite atende uma conexão por vez; concorrência real só com `DEMO_DATABASE_URL` |
| 23 | Sandbox da pessoa física escolhido pelo prefixo da chave (`sk_test_`), sem variável separada; operações marcadas e limite diário próprio | Variável `DEPIX_ENV` | Uma chave de teste em produção vira modo de teste inteiro; a faixa na carteira e o aviso no log deixam isso visível |
| 24 | Comerciante via DePix App com a chave dele, como no Pix2DePix (ADR-13); só os checkouts criados aqui são espelhados; produtos e cobranças ficam no DePix App | Espelhar tudo; usar a chave do operador | Vendas por link de produto aparecem só nas estatísticas do produto |
| 25 | Deduplicação do webhook gravada só após processar | Gravar ao receber | Duas entregas simultâneas podem consultar duas vezes; a consulta é idempotente |
| 26 | Corpo JSON limitado a 100 kB, com exceção só para a rota de anexo | Limite global maior | Nenhum |
| 27 | A carteira consulta o Esplora pelo próprio domínio (`/esplora/`, repasse no nginx dela para a `liquid.network`), sem Blockstream (pedido do responsável, 9/12/2026) | Navegador direto no Esplora público; vários Esploras públicos em sequência | Todos os visitantes saem pelo IP do servidor e dividem o limite do Esplora de cima; cache de transações e blocos, limite por visitante (IP real, sem confiar em cabeçalho do visitante) e teto geral seguram isso, e um Esplora próprio resolve |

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
| RF-12 a RF-16 | `merchant.ts`, `pix2depix.ts`, `p2d-status.ts`, `apps/web/components/merchant.tsx` | `merchant.test.ts`, `wallet.test.ts` |
| RF-17 | `p2d-events.ts` | `merchant.test.ts` |
| RF-18 | `admin-p2d.ts`, `apps/web/components/admin-p2d.tsx` | `merchant.test.ts` |
| RF-19 | `liquid-chain.ts` | `merchant.test.ts` |
| RF-20 | `depixapp.ts`, `operations.ts`, `webhooks.ts`, `apps/web/app/page.tsx` | `depixapp.test.ts`, `api.test.ts`, `lib.test.ts` |
| RF-21 | `config.ts`, `app.ts`, `operations.ts`, `sponsor.ts`, `status.ts` | `sandbox.test.ts`, `domain.test.ts` |
| RF-22 | `admin-depixapp.ts`, `apps/web/components/admin-depixapp.tsx` | `admin-depixapp.test.ts` |
| RF-23 | `merchant-depix.ts`, `apps/web/components/merchant-depix.tsx` | `merchant-depix.test.ts` |

## 22. Histórico de alterações

Mais recente primeiro.

| Data | Alteração |
|---|---|
| 9/12/2026 | Revisão adversarial do repasse `/esplora/` (6 achados distintos, todos confirmados): o limite por visitante usava o `CF-Connecting-IP`, que qualquer um inventa indo direto ao servidor sem a Cloudflare; agora o visitante é o IP real pelo `X-Forwarded-For`, aceito só de endereços privados e das faixas da Cloudflare (`real_ip_recursive`), e há um teto geral de 50 pedidos por segundo. O `Vary` do Esplora não divide mais o cache. `NEXT_PUBLIC_ESPLORA_URL` com `//host` entra na CSP. Documentação: passo 2 da implantação com `ESPLORA_UPSTREAM`, tabela de testes da carteira completa (`wallet.test.ts` 16, `convert.test.ts`), contagem de ADRs. 4 testes novos em `csp.test.ts`; 247 na API e 46 na carteira, rodados na VPS |
| 9/12/2026 | Sem Blockstream (pedido do responsável): a carteira consulta o Esplora pelo próprio domínio, em `/esplora/`, e o nginx da imagem repassa à `liquid.network` (`ESPLORA_UPSTREAM`), sem cookies nem o IP de quem visita, com cache de 7 dias para transações e cabeçalhos de bloco e limite de 20 pedidos por segundo por visitante (rajada de 200). A CSP libera só o próprio domínio e a API. O Esplora é resolvido na primeira sincronização (abrir a carteira não precisa de rede). `ESPLORA_URL` da API passa a `https://liquid.network/api`. O build da carteira roda `nginx -t` (ADR-27). Testes: 4 em `csp.test.ts` (novo), 2 em `sync.test.ts`, 1 em `domain.test.ts`; 247 na API e 42 na carteira, rodados na VPS, e o repasse conferido num container de teste (CSP, consulta, cache, envio e limite) |
| 9/12/2026 | Carteira com dois Esploras (Blockstream e `liquid.network`): em produção o Esplora da Blockstream respondeu 429 sem cabeçalho CORS, que o navegador mostra como erro de rede. Agora um erro de rede também pausa aquele Esplora, e a mesma sincronização (ou envio) passa na hora para o próximo; quando todos recusam, a carteira espera a menor pausa pedida. `NEXT_PUBLIC_ESPLORA_URL` aceita uma lista separada por vírgulas (padrão: os dois) e a CSP libera todos. 3 testes novos em `sync.test.ts` |
| 9/12/2026 | API pode rodar sem a chave da DePix App (pedido do responsável, que não tem a chave `sk_live_`): `DEPIX_API_KEY` e `WEBHOOK_SECRET` opcionais (vazias contam como ausentes; chave sem segredo é recusada). Sem a chave, `/v1/config` informa `pix: false`, depósito e saque da pessoa física respondem 503 `pix_unavailable` sem gravar nada, o webhook da DePix App (mesmo com `WEBHOOK_SECRET` e assinatura válida) e todas as rotas do painel DePix App respondem 503 `not_configured`, o reconciliador pula as operações Pix e a carteira esconde Depositar e Sacar. `docker-compose.yml` não exige mais as duas variáveis. Suíte da API: 246 testes, rodada na VPS |
| 9/12/2026 | Área do comerciante pela PDV DePix (`pdvdepix.ts`, `pdv-merchant.ts`, migração 010, tela `merchant-pdv.tsx`): o comerciante conecta a própria chave `at_` (cifrada), faz a matrícula da loja e cria cobranças Pix; o status vem de `GET /transactions/{id}`. Sem webhook (a PDV DePix não documenta a assinatura), sem saques e sem sandbox (a PDV DePix não tem). `PDV_API_URL` opcional. Suíte da API: 238 testes |
| 9/12/2026 | `docker-compose.yml` repassa `BRSWAP_API_URL`, `BRSWAP_API_KEY` e `BRSWAP_API_SECRET` à API; `BRSWAP_API_KEY` e `BRSWAP_API_SECRET` vazias contam como ausentes, para a API iniciar com a conversão desligada (antes, a variável vazia impedia a API de subir) |
| 9/12/2026 | Conversão para outra rede pela BrSwap (commit `48ccd3e`): cliente da API de parceiros com verificação de assinatura do webhook (`brswap.ts`); rotas `/v1/brswap/quote`, `/v1/brswap/orders` e `/v1/webhooks/brswap` (`brswap-routes.ts`); tabela `brswap_order` (migração 009); `BRSWAP_API_URL`, `BRSWAP_API_KEY` e `BRSWAP_API_SECRET` opcionais, sem elas as rotas respondem 503; carteira envia USDt Liquid (`wallet.prepare` aceita o ativo, padrão DePiX), tela Converter e conversão exata de valores decimais (`toBaseUnits`). Testes: 14 da BrSwap na API e 33 na carteira. Suíte da API: 227 testes passando em 9/12 com PostgreSQL local |
| 7/12/2026 | Demo: opção `DEMO_DEPIX_API_KEY` (só `sk_test_`) para usar o sandbox real da DePix App no lugar do simulador |
| 4/12/2026 | Branch `fix/robustez-e-demo` juntado ao `main` (pull request #1, CI com testes, build e imagens passando); `PROJETO.md` atualizado |
| 4/12/2026 | Tudo da documentação do DePix App, menos `/api/agents/*`: txid do saque e motivos de recusa (migração 007), `idempotency_in_flight` repetido, 429 como `provider_busy` com `Retry-After`, webhook deduplicado por `X-DePix-Event-Id`, taxa estimada na carteira; sandbox `sk_test_` para pessoa física (ADR-23, substitui o ADR-08); painel com conta, verificação, logs de webhook e tickets; comerciante via DePix App com checkouts Pix e DePix, produtos, cobranças recorrentes com multa e juros e webhook próprio (migração 008, ADR-24); CORS passa a permitir PUT e PATCH (o PUT da área do comerciante era barrado no navegador); corpo JSON limitado a 100 kB salvo anexos (ADR-26); demo com simulador da DePix App e `DEMO_WEB_ORIGIN` |
| 3/12/2026 | Correções da revisão: sincronização da carteira com tempo limite, `Retry-After`, espera crescente e limite de tentativas (ADR-20); webhooks fora do limite por IP (ADR-21); Esplora do operador e do monitoramento pelo mesmo portão; `ESPLORA_URL`, `NEXT_PUBLIC_ESPLORA_URL`, `P2D_*`, `SPONSOR_*` e `RATE_LIMIT_PER_MINUTE` no Docker; `npm run demo` sem chaves (ADR-22); endereço fixo da carteira para cadastrar como padrão no Pix2DePix; Copiar com alternativa; job de imagens no CI |
| 3/12/2026 | Novo `docs/PROJETO.md`: visão geral em linguagem direta, inventário, linha do tempo do que foi feito, revisão e próximos passos. Este documento segue como referência técnica |
| 3/12/2026 | Guia completo do comerciante na tela de conexão e na aba Conta e configurações |
| 3/12/2026 | Pix2DePix completo: sandbox e produção por comerciante, split, nome e metadados, saque por DePix, máquina de estados com proteção contra respostas antigas, liquidação conferida, fila de eventos de webhook com deduplicação e reprocessamento, reconciliação com a lista remota, monitoramento Liquid, painel administrativo, verificador do sandbox real (migração 006). `PIX2DEPIX_API_URL` passa a ser `P2D_API_URL`. Painel não quebra com linha ilegível |
| 2/12/2026 | Repositório git iniciado: quebras de linha no padrão Linux (`.gitattributes`); arquivos `.zip` ficam fora do repositório |
| 2/12/2026 | Área do comerciante com Pix2DePix: conexão, cobranças, cancelamento, saques, webhook e conciliação (migração 005); taxa da rede paga pelo operador também no saque do comerciante; carteira aceita endereço de depósito não confidencial |
| 2/12/2026 | Documentação consolidada neste arquivo; substitui `01-visao-escopo.md`, `02-arquitetura.md` e `03-operacao.md` |
| 2/12/2026 | Taxa da rede dos saques paga pelo operador na transação do usuário; transação de cada saque guardada no servidor (migração 004) |
| 2/12/2026 | Só produção: rede principal, DePix real, `sk_live_`, HTTPS obrigatório; simulador e sandbox removidos (migração 003); proteção contra pagar o saque duas vezes no navegador |
| 2/12/2026 | Integração com o DePix App; taxa do provedor como saída explícita (migração 002); `error` deixou de ser situação final |
| 2/12/2026 | Correção: token do painel podia ir para a URL antes de a página carregar |
| 2/12/2026 | MVP inicial: API, carteira, painel, auditoria, conciliação (migração 001) |
