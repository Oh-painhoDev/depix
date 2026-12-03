# Regras do projeto

- `docs/DOCUMENTACAO.md` é a documentação completa e única do projeto. Toda mudança de código, configuração, migração, API ou decisão atualiza as seções afetadas **na mesma entrega**, e ganha uma linha no topo do "Histórico de alterações". Mudança de rota também atualiza `docs/openapi.yaml`.
- Não criar outros documentos que repitam esse conteúdo; o `README.md` só aponta para ele.
- Ao atualizar contagens de testes ou o que foi verificado, use o resultado da última execução real, nunca uma estimativa.
- Só produção: rede Liquid principal e chave `sk_live_`. Não reintroduzir modo de teste sem pedido do responsável.
