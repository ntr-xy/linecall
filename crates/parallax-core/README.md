# parallax-core

The protocol's shared contracts in Rust, used by the on-chain programs (SBPFv3, `no_std`) and off-chain code: spec
hashing, evidence roots, commitments, status codes. Every hash is locked by the golden vectors in `vectors/` at the
repo root, which the TypeScript mirror ([packages/core](../../packages/core)) must also pass.

```sh
cargo test -p parallax-core
```
