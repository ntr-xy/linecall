// Commit-reveal layout. Mirror of crates/parallax-core/src/commitment.rs; locked by vectors/commitment.json.
//
//   sha256("parallax/commit/v1\n" || round[32] || verifier[32] || value:u64 LE || evidence_root[32] || status:u8 || salt[32])
//
// round = Round account address, verifier = Verifier account address. A non-ok status always carries value 0.

import { ascii, bytes32, sha256, u64le } from "./bytes";
import { READING_STATUS, type ReadingStatus } from "./status";

export const COMMIT_TAG = ascii("parallax/commit/v1\n");

export type Reveal = { readonly value: bigint; readonly evidenceRoot: Uint8Array; readonly status: ReadingStatus };

/** The only way to build a Reveal: enforces 32-byte root, u64 value, and value 0 for every non-ok status. */
export function reveal(value: bigint, evidenceRoot: Uint8Array, status: ReadingStatus): Reveal {
  if (status !== "ok" && value !== 0n) throw new Error(`a ${status} reveal must carry value 0, got ${value}`);
  u64le(value);
  return { value, evidenceRoot: bytes32(evidenceRoot, "evidence root"), status };
}

export type CommitInput = { round: Uint8Array; verifier: Uint8Array; reveal: Reveal; salt: Uint8Array };

export function commitmentPreimage({ round, verifier, reveal: r, salt }: CommitInput): Uint8Array {
  const parts = [
    COMMIT_TAG,
    bytes32(round, "round"),
    bytes32(verifier, "verifier"),
    u64le(r.value),
    r.evidenceRoot,
    Uint8Array.of(READING_STATUS[r.status]),
    bytes32(salt, "salt"),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (out.set(p, at), at + p.length), 0);
  return out;
}

export const commitment = (input: CommitInput): Uint8Array => sha256(commitmentPreimage(input));
