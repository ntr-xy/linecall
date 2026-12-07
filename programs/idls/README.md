# pm-AMM's IDL (upstream)

The prediction-market AMM the adapter opens markets on: sparkfun-labs/pm-amm (MIT), deployed on devnet by its authors
and not built from source here. This folder holds its IDL, `pm_amm.json`, byte for byte as upstream publishes it: the
adapter's and its test crate's `declare_program!(pm_amm)` read it from here (Anchor looks for `idls/` in the crate's
folder, then in each parent, so this is the one place both find). The IDL's sha256, and the deployed binary's program id, slot and sha256, are pinned in
[../pmamm-tests/pins.json](../pmamm-tests/pins.json); `scripts/fetch-programs.ts` checks the IDL and fetches the
binary for the LiteSVM tests.
