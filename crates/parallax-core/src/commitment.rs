//! Commit-reveal layout. A verifier commits to
//!
//! ```text
//! sha256("parallax/commit/v1\n" || round[32] || verifier[32] || value:u64 LE || evidence_root[32] || status:u8 || salt[32])
//! ```
//!
//! `round` is the Round account address (it snapshots the spec hash and window), `verifier` the Verifier account
//! address (the stake identity; operator keys may rotate). Only footage-derived statuses are committable
//! ([`ReadingStatus::is_footage_derived`]) and a non-ok status always carries value 0: [`Reveal::new`] is the only way
//! to build a reveal and enforces both, so no client built on this crate can commit what the oracle refuses to reveal.

use crate::status::ReadingStatus;

pub const COMMIT_TAG: &[u8] = b"parallax/commit/v1\n";
pub const PREIMAGE_LEN: usize = COMMIT_TAG.len() + 32 + 32 + 8 + 32 + 1 + 32;

/// What a verifier reveals about a window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Reveal {
    value: u64,
    evidence_root: [u8; 32],
    status: ReadingStatus,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InvalidReveal {
    /// The status is not derived from footage (feed_down, missing_segments): verifiers abstain instead.
    NotCommittable { status: ReadingStatus },
    /// A reading that is not ok must carry value 0.
    ValueWithoutOk { status: ReadingStatus, value: u64 },
}

impl Reveal {
    pub fn new(value: u64, evidence_root: [u8; 32], status: ReadingStatus) -> Result<Self, InvalidReveal> {
        if !status.is_footage_derived() {
            return Err(InvalidReveal::NotCommittable { status });
        }
        if status != ReadingStatus::Ok && value != 0 {
            return Err(InvalidReveal::ValueWithoutOk { status, value });
        }
        Ok(Self { value, evidence_root, status })
    }

    pub fn value(&self) -> u64 {
        self.value
    }

    pub fn evidence_root(&self) -> &[u8; 32] {
        &self.evidence_root
    }

    pub fn status(&self) -> ReadingStatus {
        self.status
    }
}

/// The exact bytes that are hashed.
pub fn preimage(round: &[u8; 32], verifier: &[u8; 32], reveal: &Reveal, salt: &[u8; 32]) -> [u8; PREIMAGE_LEN] {
    let mut out = [0u8; PREIMAGE_LEN];
    let mut at = 0;
    for part in [
        COMMIT_TAG,
        round.as_slice(),
        verifier.as_slice(),
        &reveal.value.to_le_bytes(),
        reveal.evidence_root.as_slice(),
        &[reveal.status.code()],
        salt.as_slice(),
    ] {
        out[at..at + part.len()].copy_from_slice(part);
        at += part.len();
    }
    debug_assert_eq!(at, PREIMAGE_LEN);
    out
}

pub fn commitment(round: &[u8; 32], verifier: &[u8; 32], reveal: &Reveal, salt: &[u8; 32]) -> [u8; 32] {
    crate::sha256(&[&preimage(round, verifier, reveal, salt)])
}
