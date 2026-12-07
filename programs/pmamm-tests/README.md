# pmamm-tests

LiteSVM integration tests of the adapter, run against the pinned upstream pm-AMM and Metaplex Token Metadata binaries.
[pins.json](pins.json) pins each binary's program id, deploy slot and sha256, and pm-AMM's IDL
([../pmamm/idls/pm_amm.json](../pmamm/idls/pm_amm.json)) by sha256. `bun run fetch-programs` puts the binaries in `bin/`
(gitignored) from the local sha256 cache, dumping them from devnet only on first use; the tests check every sha256
before loading. A test crate, not a program: `scripts/check.sh` does not SBF-build it.

```sh
bun run fetch-programs
cargo test -p pmamm-tests
```
