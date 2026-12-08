# parallax-api

One process: the chain indexer (finalized reads into SQLite), the REST API (`GET /v1/openapi.json` describes every
route), `WS /v1/live` change notifications, and the drip that funds signed-in players' own wallets with devnet mUSDC and fee SOL.
Configured from the environment only (`src/config.ts`); the design is [DESIGN.md](DESIGN.md).

Live at https://api.linecall.trade.

```sh
# PARALLAX_DB (its SQLite file) and PARALLAX_SPECS_DIR (the repo's specs/) are required; the rest have defaults, but
# the drip (PARALLAX_DRIP_KEYPAIR) also needs the web app's Privy app id (PARALLAX_PRIVY_APP_ID): it funds only that
# app's signed-in players (DESIGN.md §7)
PARALLAX_DB=api.db PARALLAX_SPECS_DIR=../../specs bun src/main.ts
bun test
```
