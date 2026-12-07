# parallax-api

One process: the chain indexer (finalized reads into SQLite), the REST API (`GET /v1/openapi.json` describes every
route), `WS /v1/live` change notifications, and the drip that funds new players with devnet mUSDC and fee SOL.
Configured from the environment only (`src/config.ts`); the design is [DESIGN.md](DESIGN.md).

Live at https://api.linecall.trade.

```sh
bun src/main.ts
bun test
```
