// Spec and Readings from the golden vectors: the Tokyo spec and the readings that follow it, moved to any window.

import { decodeSpec, evidenceRoot, fromHex, ReadingV2, toHex, type Reading } from "@parallax/core";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import readingVectors from "../../../vectors/reading.json";
import specVectors from "../../../vectors/spec_hash.json";

const tokyo = specVectors.valid.find((c) => c.name === "tokyo-yasukuni v1")!;
export const SPEC = decodeSpec(new TextEncoder().encode(tokyo.canonical));

const byName = (name: string) => ReadingV2.parse(readingVectors.againstSpec.find((c) => c.name === name)!.reading);
const OK = byName("ok follows tokyo");
const FEED_DOWN = byName("feed down follows tokyo");
const MISSING = byName("missing segments follows tokyo");

/** The vectors' window start (unix seconds): on a 600 s cadence it has offset 420. */
export const VECTOR_WINDOW = OK.window.startMs / 1000;

/** The same reading for the window starting at `windowStart` (unix seconds), its evidence root recomputed. */
function moved(r: Reading, windowStart: number): Reading {
  const delta = windowStart * 1000 - r.window.startMs;
  const segments = r.segments.map((s) => ({ ...s, pdtMs: s.pdtMs + delta }));
  const root = evidenceRoot(segments.map((s) => ({ ...s, payloadHash: fromHex(s.payloadHash) })));
  return ReadingV2.parse({
    ...r,
    window: { ...r.window, startMs: windowStart * 1000 },
    segments,
    evidenceRoot: toHex(root),
  });
}

export function fixture(windowStart = VECTOR_WINDOW) {
  return {
    ok: moved(OK, windowStart),
    feedDown: moved(FEED_DOWN, windowStart),
    missing: moved(MISSING, windowStart),
  };
}

/** A specs directory holding the Tokyo spec under its hash. */
export function specsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "verifier-specs-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SPEC.hash}.json`), SPEC.bytes);
  return dir;
}
