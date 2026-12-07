# pm-AMM (upstream)

The prediction-market AMM the adapter opens markets on: sparkfun-labs/pm-amm (MIT), deployed on devnet by its authors.
Pinned here: its IDL (`pm_amm.json`, which the adapter's `declare_program!` reads from this folder), and in
[../fixtures/programs.json](../fixtures/programs.json) the deployed binary's program id, slot and sha256, which
`scripts/fetch-programs.ts` downloads and checks for the LiteSVM tests. Not built from source here.
