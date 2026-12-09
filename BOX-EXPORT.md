# Box export, 2026-12-09

Andrew exported every file the agent box's `jev-ask` reads, as vault inbox captures (`00-inbox/2026-12-09-[now]-jev-export-2026-12-09-*`, manifest included). Each file below was copied byte for byte from its capture; the sha256 is the box's, and the copy here matched it on import. No file held a secret (`client.mjs` reads `TYPESAFE_API_KEY` from the environment), so nothing was redacted.

| Repo path | Box path | sha256 | bytes |
|---|---|---|---|
| `bin/jev-ask` | `/home/box/.local/bin/jev-ask` | `88f62fc4dd306164…` | 155 |
| `lib/jev-ask.mjs` | `/home/box/jev/lib/jev-ask.mjs` | `0b88bb93ce8bdcf3…` | 5138 |
| `lib/helpers.mjs` | `/home/box/jev/lib/helpers.mjs` | `2c0a8a8af99ffaf4…` | 718 |
| `client.mjs` | `/home/box/jev/jev-toolkit/client.mjs` | `2a416d2f59f64f62…` | 4586 |
| `use-cases/ainsley-cluster/clusters.json` | `/home/box/jev/use-cases/ainsley-cluster/clusters.json` | `0ba2213299a17bd2…` | 1627 |
| `use-cases/ainsley-cluster/usecase.mjs` | `/home/box/jev/use-cases/ainsley-cluster/usecase.mjs` | `d3996c8921d510ac…` | 2255 |
| `use-cases/andrew-done/usecase.mjs` | `/home/box/jev/use-cases/andrew-done/usecase.mjs` | `c1a9495a49683428…` | 4577 |
| `use-cases/carol-cr-tier/usecase.mjs` | `/home/box/jev/use-cases/carol-cr-tier/usecase.mjs` | `63795e1b8e7b4016…` | 4375 |
| `use-cases/charlie-skeleton/usecase.mjs` | `/home/box/jev/use-cases/charlie-skeleton/usecase.mjs` | `45edf16e35bba733…` | 2610 |
| `use-cases/danny-relevance/usecase.mjs` | `/home/box/jev/use-cases/danny-relevance/usecase.mjs` | `f3ea44e5ea2f102e…` | 2457 |
| `use-cases/donna-triage/usecase.mjs` | `/home/box/jev/use-cases/donna-triage/usecase.mjs` | `ee4189edcbcd823b…` | 2048 |
| `use-cases/joey-relevance/usecase.mjs` | `/home/box/jev/use-cases/joey-relevance/usecase.mjs` | `06e39217c3f3e17f…` | 2497 |
| `use-cases/leo-route/roster.json` | `/home/box/jev/use-cases/leo-route/roster.json` | `8db0eca8eae2f55c…` | 2459 |
| `use-cases/leo-route/usecase.mjs` | `/home/box/jev/use-cases/leo-route/usecase.mjs` | `ce786cb747306a2f…` | 2772 |
| `use-cases/leo-sweep/usecase.mjs` | `/home/box/jev/use-cases/leo-sweep/usecase.mjs` | `05d7ca2e277a17df…` | 2509 |
| `use-cases/solidcraft-cr/usecase.mjs` | `/home/box/jev/use-cases/solidcraft-cr/usecase.mjs` | `69f5d712f0f15885…` | 2104 |
| `use-cases/solidcraft-inputs/usecase.mjs` | `/home/box/jev/use-cases/solidcraft-inputs/usecase.mjs` | `77eaba2c17862d00…` | 18059 |

`client.mjs` on the box was already identical to this repo's at `main` 39323fd.

Not imported: `/workspace/solidcraft/qc_gen/catalog/finishes.json`. It is SolidCraft's catalog, read by the `solidcraft-inputs` lane at run time, and SolidCraft stays its source. Also left on the box: shadow logs, backups (`usecase.mjs.bak-2026-10-24`, `usecase.v1.mjs.bak`), `~/jev/README-use-cases.md` and `node_modules`.
