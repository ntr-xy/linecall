//! Parallax shared contracts, used by the on-chain programs (SBPFv3, `no_std`) and by off-chain code.
//!
//! Every hash here is locked by the golden vectors in `vectors/` at the repo root, which `@parallax/core`
//! (TypeScript) must also pass. One hash function serves both targets: `solana_sha256_hasher::hashv` is the
//! sha256 syscall on SBF and the `sha2` crate on the host.
//!
//! Domain tags all have the form `parallax/<name>/v<n>\n`; the newline makes them prefix-free.
#![cfg_attr(not(test), no_std)] // unit tests compare against std f64 references

#[cfg(feature = "alloc")]
extern crate alloc;

pub mod commitment;
#[cfg(feature = "alloc")]
pub mod evidence;
pub mod fixed;
pub mod lmsr;
pub mod source;
pub mod spec;
pub mod status;

/// sha256 over the concatenation of `parts`.
#[inline(always)]
pub(crate) fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    solana_sha256_hasher::hashv(parts).to_bytes()
}
