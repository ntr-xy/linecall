// Commit-reveal layout. Mirror of crates/parallax-core/src/commitment.rs; locked by vectors/commitment.json.
//
//   sha256("parallax/commit/v1\n" || round[32] || verifier[32] || value:u64 LE || evidence_root[32] || status:u8 || salt[32])
//
// round = Round account address, verifier = Verifier account address. A non-ok status always carries value 0.

import { ascii, bytes32, sha256, u64le } from "./bytes";
import { isFootageDerived, statusCode, type ReadingStatus } from "./status";

export const COMMIT_TAG = ascii("parallax/commit/v1\n");

/**
 * What a verifier reveals about a window. Opaque: Reveal.of is the only constructor, so every Reveal has a u64
 * value, a 32-byte root, a known status, and value 0 unless the status is ok (as Rust's private fields enforce).
 */
export class Reveal {
  readonly #root: Uint8Array;

  private constructor(
    readonly value: bigint,
    root: Uint8Array,
    readonly status: ReadingStatus,
  ) {
    this.#root = root;
  }

  static of(value: bigint, evidenceRoot: Uint8Array, status: string): Reveal {
    statusCode(status);
    if (!isFootageDerived(status as ReadingStatus))
      throw new Error(`a ${status} reading is not committable: verifiers abstain instead`);
    if (status !== "ok" && value !== 0n) throw new Error(`a ${status} reveal must carry value 0, got ${value}`);
    u64le(value);
    return new Reveal(value, bytes32(evidenceRoot, "evidence root").slice(), status as ReadingStatus);
  }

  get evidenceRoot(): Uint8Array {
    return this.#root.slice();
  }
}

export type CommitInput = { round: Uint8Array; verifier: Uint8Array; reveal: Reveal; salt: Uint8Array };

export function commitmentPreimage({ round, verifier, reveal: r, salt }: CommitInput): Uint8Array {
  if (!(r instanceof Reveal)) throw new Error("reveal must be built with Reveal.of");
  const parts = [
    COMMIT_TAG,
    bytes32(round, "round"),
    bytes32(verifier, "verifier"),
    u64le(r.value),
    r.evidenceRoot,
    Uint8Array.of(statusCode(r.status)),
    bytes32(salt, "salt"),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (out.set(p, at), at + p.length), 0);
  return out;
}

export const commitment = (input: CommitInput): Uint8Array => sha256(commitmentPreimage(input));
