## Approach
- Read existing files before writing. Don't re-read unless changed.
- Thorough in reasoning, concise in output.
- Skip files over 100KB unless required.
- No sycophantic openers or closing fluff.
- No emojis or em-dashes.
- Do not guess APIs, versions, flags, commit SHAs, or package names. Verify by reading code or docs before asserting.

## Documentation
- `docs/DOCUMENTACAO.md` is the complete technical reference. Every change to code, configuration, migrations, API or decisions updates the affected sections in the same delivery and adds a line at the top of its "Histórico de alterações". A route change also updates `docs/openapi.yaml`.
- `docs/PROJETO.md` is the plain-language overview (inventory, timeline, known problems, next steps). Keep its numbers, timeline and "problemas conhecidos" current in the same delivery.
- Do not create other documents that repeat this content; `README.md` only points to them (plus the demo instructions).
- Test counts and "what was verified" come from the last real run, never an estimate.

## Product constraints
- Individuals (DePix App): production with `sk_live_` keys on Liquid mainnet; the owner asked on 2026-12-04 for the DePix App sandbox too (`sk_test_`, chosen by the key, nothing is paid and the wallet shows a test banner). Keep both.
- Merchants (Pix2DePix): sandbox (`p2d_test_`) and production (`p2d_live_`), as the owner asked. Never hardcode real keys, webhook secrets or the operator's 12 words.
