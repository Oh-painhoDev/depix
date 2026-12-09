# Carteira DePix

Carteira web não custodial na **rede Liquid principal**, com depósito e saque Pix pelo DePix App e área do comerciante com a DePix App ou o Pix2DePix. **Movimenta dinheiro real.**

Para entender o projeto, o que existe e o que foi feito, comece por **[docs/PROJETO.md](docs/PROJETO.md)**.

A referência técnica completa (decisões, arquitetura, API, segurança, configuração, implantação, operação, testes e histórico) está em **[docs/DOCUMENTACAO.md](docs/DOCUMENTACAO.md)**. Contrato da API: [docs/openapi.yaml](docs/openapi.yaml).

- Antes de abrir ao público: [bloqueios](docs/DOCUMENTACAO.md#34-bloqueios-antes-de-abrir-ao-público)
- Implantar: [seção 16](docs/DOCUMENTACAO.md#16-implantação)
- Rodar os testes: [seção 18](docs/DOCUMENTACAO.md#18-testes)

## Demo local

Sobe a carteira, a API, o painel e a área do comerciante neste computador, com simuladores no lugar do DePix App, do Pix2DePix e do Esplora e um PostgreSQL embutido (PGlite). Não usa chave real, não precisa de Docker nem de PostgreSQL e nada sai da máquina.

```
npm ci
npm run demo
```

- Carteira: http://localhost:3000. Painel: http://localhost:3000/painel (o token do operador aparece no terminal).
- Área do comerciante: chaves do simulador `p2d_test_good` e `p2d_live_good` (Pix2DePix) ou `sk_test_good` e `sk_live_good` (DePix App), sandbox e produção simulada.
- Painel, aba DePix App: usa a chave do operador do simulador, sem perfil de comerciante; verificação e tickets funcionam.
- `DEMO_WEB_ORIGIN=http://127.0.0.1:3000 npm run demo` quando outro programa ocupa `localhost:3000`; abra então a carteira em http://127.0.0.1:3000.
- `DEMO_DEPIX_API_KEY=sk_test_... npm run demo` troca o simulador da DePix App pelo **sandbox real** dela (nada é pago): depósito, painel e comerciante falam com `api.depixapp.com`; Pix2DePix e Esplora continuam simulados. Só aceita chave `sk_test_`. O webhook da DePix App não chega ao computador local; a situação vem da consulta periódica (a cada 60 s). No PowerShell: `$env:DEMO_DEPIX_API_KEY = 'sk_test_SUA_CHAVE'; npm run demo`.
- `npm run demo -- --skip-build` reaproveita o último build.
- `DEMO_ESPLORA_429=30 npm run demo` faz o Esplora responder 429 com Retry-After de 30 s, para ver a carteira lidar com isso.
- `DEMO_DATABASE_URL=postgres://...` usa um PostgreSQL de verdade. O PGlite atende uma conexão por vez, então concorrência real (pedidos simultâneos, travas) só é exercitada no PostgreSQL.
- Usa as portas 3000 a 3003. O banco do PGlite fica em memória e some ao sair.
