// Evidence root. Mirror of crates/parallax-core/src/evidence.rs; locked by vectors/evidence.json.
//
//   sha256("parallax/evidence/v1\n" || for each segment in strictly ascending sq: sq:u64 LE || payload_hash[32])
//
// payload_hash = sha256(videoPayload(segment bytes)) (see mpegts.ts). An empty window hashes the tag alone.

import { ascii, bytes32, sha256, u64le } from "./bytes";
import { videoPayload } from "./mpegts";

export const EVIDENCE_TAG = ascii("parallax/evidence/v1\n");

export type EvidenceSegment = { sq: number; payloadHash: Uint8Array };

export function evidenceRoot(segments: readonly EvidenceSegment[]): Uint8Array {
  const parts = [EVIDENCE_TAG];
  segments.forEach((s, i) => {
    if (!Number.isSafeInteger(s.sq) || s.sq < 0)
      throw new Error(`segment ${i}: sq ${s.sq} is not a non-negative safe integer`);
    if (i > 0 && s.sq <= segments[i - 1]!.sq) throw new Error(`segment ${i}: sq ${s.sq} is not above the previous one`);
    parts.push(u64le(BigInt(s.sq)), bytes32(s.payloadHash, `segment ${i} payload hash`));
  });
  return sha256(...parts);
}

export type SegmentEvidence = { payloadHash: Uint8Array; accessUnits: number };

/** sha256 of a segment's video elementary stream, and its access-unit count (to check against fps × duration). */
export function segmentEvidence(segment: Uint8Array): SegmentEvidence {
  const { payload, accessUnits } = videoPayload(segment);
  return { payloadHash: sha256(payload), accessUnits };
}
