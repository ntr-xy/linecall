# Programs

The Solana programs (Anchor 1.2.2, SBPFv3, devnet) and their tests. Build them only with
[scripts/build-sbf.sh](../scripts/build-sbf.sh): `anchor build` is not used, and anchor-cli is used only for the IDL.

Source paths here are fixed: a program's built bytes embed them, so building from this layout reproduces the deployed
hashes listed in the [README](../README.md#verify-it-on-devnet).

| | |
| --- | --- |
| [oracle](oracle) | feeds, verifiers, commit-reveal rounds settled on the median, the hour-of-day histogram, rewards |
| [pmamm](pmamm) | the adapter that opens, seeds and resolves markets on the upstream pm-AMM |
| [pmamm-tests](pmamm-tests) | LiteSVM tests of the adapter against the pinned upstream binaries (a test crate, not a program) |
| [idls](idls) | the upstream pm-AMM's vendored IDL, which `declare_program!` reads |

```sh
scripts/build-sbf.sh oracle     # target/deploy/oracle.so, target/idl/oracle.json
bun run fetch-programs          # pinned binaries for pmamm-tests
cargo test -p oracle -p pmamm -p pmamm-tests
```

After an interface change, `scripts/sync-chain-idl.sh` refreshes the IDL copies in
[packages/chain/idl](../packages/chain/idl).
