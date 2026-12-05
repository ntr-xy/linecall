// The one module that knows which Reading version the API accepts (v1 on this branch; v2 adds the stream's source,
// which checkReading then compares with the Round's). Everything else handles an Envelope through these functions, so
// moving to v2 changes this file only.

import {
  canonicalize,
  checkReading,
  revealOf,
  SignedReadingV1,
  verifySignedReading,
  type EncodedSpec,
  type SignedReading,
} from "@parallax/core";
import type { SourceLocator } from "@parallax/core";

/** The request schema (documented in OpenAPI). */
export const EnvelopeSchema = SignedReadingV1;

export type Envelope = SignedReading;

/** Schema-valid and signed by its operator key: throws a ZodError (malformed) or an Error (bad signature). */
export const verifyEnvelope = (body: unknown): Envelope => verifySignedReading(body);

/** The exact canonical JSON stored and served (JCS). */
export const canonicalEnvelope = (env: Envelope): string => canonicalize(env);

/** The window the reading is of (unix seconds) and the spec it follows. */
export const readingOf = (env: Envelope) => ({
  windowStart: env.reading.window.startMs / 1000,
  specHash: env.reading.specHash,
  status: env.reading.status,
});

/**
 * Throws ReadingMismatch unless the reading follows `spec` for a round reading `source`. v1 readings carry no source;
 * v2's `checkReading(reading, spec, source)` checks it.
 */
export function checkAgainstRound(env: Envelope, spec: EncodedSpec, _source: SourceLocator): void {
  checkReading(env.reading, spec);
}

/** The (value, evidence root, status) a verifier committed to for this reading; throws for a non-footage status. */
export const revealFor = (env: Envelope) => revealOf(env.reading);
