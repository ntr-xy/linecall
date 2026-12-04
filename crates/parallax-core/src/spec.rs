//! Spec hash: `sha256("parallax/spec/v1\n" || bytes)`, where `bytes` is the spec file exactly as stored.
//!
//! A spec file is valid only if it is already in canonical form (integer-only RFC 8785 JCS). That check, and the
//! schema, live in `@parallax/core` (TypeScript), the only producer and consumer of spec JSON before the Rust engine
//! port. The port must pass `vectors/jcs.json` before it may hash specs it did not receive in canonical form.
//! No program ever canonicalizes: the chain stores the hash.

pub const SPEC_TAG: &[u8] = b"parallax/spec/v1\n";

/// Hash of a spec file's canonical bytes.
pub fn spec_hash(canonical_bytes: &[u8]) -> [u8; 32] {
    crate::sha256(&[SPEC_TAG, canonical_bytes])
}
