# pmamm (the market adapter)

Opens pm-AMM markets on oracle rounds with a program PDA as market authority, resolves them from the oracle's Round
accounts (read directly, never CPI'd; a failed window rolls the market to the feed's next operating window), and moves
creator fees from third-party trades into the oracle's reward vault. Opening is permissionless.

Devnet: `83HQGng5ykjMKmoTKF4hmcq2kahQSvVVq2CF1yLSDtE2`.

```sh
scripts/build-sbf.sh pmamm
cargo test -p pmamm-tests       # LiteSVM, against the pinned pm-AMM binary (../pmamm-tests)
```

pm-AMM's vendored IDL is in [../idls/](../idls/), where `declare_program!(pm_amm)` finds it from both this crate and
[../pmamm-tests](../pmamm-tests). Comments in `src/` that name `idls/pm_amm.json`, `fixtures/programs.json`
and `tests/pmamm` are historical (now `idls/pm_amm.json` here, `../pmamm-tests/pins.json` and `../pmamm-tests`): the
source is not edited for them, since any edit, even to a comment, can move panic locations and change the deployed bytes.
