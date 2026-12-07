# pmamm-tests (tests/pmamm)

LiteSVM integration tests of the adapter, run against the pinned upstream pm-AMM binary
([fixtures/programs.json](../../fixtures/programs.json) and [idls/pm_amm.json](../../idls/pm_amm.json); fetched by `scripts/fetch-programs.ts`, checked by sha256).

```sh
cargo test -p pmamm-tests
```
