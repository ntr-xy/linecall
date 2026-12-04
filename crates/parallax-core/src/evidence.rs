//! Evidence root: what footage a reading was computed from.
//!
//! ```text
//! sha256("parallax/evidence/v2\n" || for each segment in strictly ascending sq:
//!        sq:u64 LE || pdt_ms:u64 LE || dur_ms:u32 LE || payload_hash[32])
//! ```
//!
//! `payload_hash` is sha256 of the segment's video elementary stream: the concatenated PES payload bytes of its one
//! H.264 stream, as extracted by `@parallax/core`'s MPEG-TS demuxer (locked by `vectors/mpegts.json`). It is
//! independent of container mux, audio and the CDN node. `pdt_ms` (#EXT-X-PROGRAM-DATE-TIME, ms since the epoch) and
//! `dur_ms` (#EXTINF) are bound too, so agreeing on the root means agreeing on where the footage sits in time, not just
//! on its bytes (S1: every session maps sq to the same ms). The root covers the segments actually fetched, so an empty
//! window hashes the tag alone; whether coverage is complete is the reading's status, not the root's business.

use alloc::vec::Vec;

pub const EVIDENCE_TAG: &[u8] = b"parallax/evidence/v2\n";
pub const LEAF_LEN: usize = 8 + 8 + 4 + 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Segment {
    pub sq: u64,
    pub pdt_ms: u64,
    pub dur_ms: u32,
    pub payload_hash: [u8; 32],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EvidenceError {
    /// Segment `index` does not have a larger sq than the one before it.
    NotAscending { index: usize },
}

pub fn evidence_root(segments: &[Segment]) -> Result<[u8; 32], EvidenceError> {
    let mut buf = Vec::with_capacity(EVIDENCE_TAG.len() + segments.len() * LEAF_LEN);
    buf.extend_from_slice(EVIDENCE_TAG);
    for (index, s) in segments.iter().enumerate() {
        if index > 0 && s.sq <= segments[index - 1].sq {
            return Err(EvidenceError::NotAscending { index });
        }
        buf.extend_from_slice(&s.sq.to_le_bytes());
        buf.extend_from_slice(&s.pdt_ms.to_le_bytes());
        buf.extend_from_slice(&s.dur_ms.to_le_bytes());
        buf.extend_from_slice(&s.payload_hash);
    }
    Ok(crate::sha256(&[&buf]))
}
