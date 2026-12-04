//! Test-only crate: `tests/vectors.rs` writes `packages/chain/test/vectors.json` from the programs' own Rust code (PDA
//! helpers, account structs serialized by Anchor), and `@parallax/chain`'s tests check the TypeScript client against
//! that file.
