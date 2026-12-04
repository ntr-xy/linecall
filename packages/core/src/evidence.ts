// Evidence root. Mirror of crates/parallax-core/src/evidence.rs; locked by vectors/evidence.json.
//
//   sha256("parallax/evidence/v2\n" || for each segment in strictly ascending sq:
//          sq:u64 LE || pdt_ms:u64 LE || dur_ms:u32 LE || payload_hash[32])
//
// pdt/dur are bound so that agreeing on the root means agreeing on where the footage sits in time.
//
// payload_hash = sha256(videoPayload(segment bytes)) (see mpegts.ts). An empty window hashes the tag alone.

import { ascii, bytes32, sha256, u32le, u64le } from "./bytes";
import { videoPayload } from "./mpegts";

export const EVIDENCE_TAG = ascii("parallax/evidence/v2\n");

export type EvidenceSegment = { sq: number; pdtMs: number; durMs: number; payloadHash: Uint8Array };

export function evidenceRoot(segments: readonly EvidenceSegment[]): Uint8Array {
  const parts = [EVIDENCE_TAG];
  segments.forEach((s, i) => {
    const nat = (v: number, what: string) => {
      if (!Number.isSafeInteger(v) || v < 0)
        throw new Error(`segment ${i}: ${what} ${v} is not a non-negative safe integer`);
      return BigInt(v);
    };
    if (i > 0 && s.sq <= segments[i - 1]!.sq) throw new Error(`segment ${i}: sq ${s.sq} is not above the previous one`);
    parts.push(
      u64le(nat(s.sq, "sq")),
      u64le(nat(s.pdtMs, "pdtMs")),
      u32le(nat(s.durMs, "durMs")),
      bytes32(s.payloadHash, `segment ${i} payload hash`),
    );
  });
  return sha256(...parts);
}

export type SegmentEvidence = { payloadHash: Uint8Array; accessUnits: number };

/** sha256 of a segment's video elementary stream, and its access-unit count (to check against fps × duration). */
export function segmentEvidence(segment: Uint8Array): SegmentEvidence {
  const { payload, accessUnits } = videoPayload(segment);
  return { payloadHash: sha256(payload), accessUnits };
}
