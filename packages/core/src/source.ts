// Source locator: which stream a feed watches. Kept out of the spec (streams rotate their ids; the spec names the
// camera by its view): the oracle stores it on the Feed and snapshots it onto each Round, and a Reading carries it.
// Mirror of crates/parallax-core/src/source.rs; locked by vectors/source.json.
//
//   binary  platform:u8 || id_len:u8 || id[32]   (34 bytes; the id's bytes, then zeros)
//   text    "<platform name>:<id>"                 e.g. youtube:ErHJBXTmm2Q
//   JSON    { "platform": "<platform name>", "id": "<id>" }   (SourceLocatorJson; strings only, so it canonicalizes)
//
// A refusal (SourceError.reason) names the first check that fails, in this order:
//   binary  length, platform code, id_len <= 32, zero padding, then the id;
//   text    a ":" separator, platform name (split at the first ":"), then the id;
//   JSON    shape (an object of exactly the string fields platform and id), platform name, then the id;
//   the id  every character in the platform's alphabet, then the platform's length.
// locatorProblem is the one rule for a platform name and id; every form ends in it.

import { z } from "zod";

/** Length of the binary form. */
export const SOURCE_LEN = 34;
/** Bytes reserved for an id in the binary form. */
export const SOURCE_ID_CAPACITY = 32;

const isAlnum = (c: number) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

/** Streaming platforms by name. `code` is the binary form's first byte (append-only; codes never change). */
export const PLATFORMS = {
  /** A YouTube live stream; the id is the 11-character video id. */
  youtube: { code: 1, idLength: 11, allows: (c: number) => isAlnum(c) || c === 0x5f || c === 0x2d },
} as const satisfies Record<string, { code: number; idLength: number; allows: (charCode: number) => boolean }>;

export type Platform = keyof typeof PLATFORMS;
export const PLATFORM_NAMES = Object.keys(PLATFORMS) as [Platform, ...Platform[]];

export type SourceRefusal = "length" | "separator" | "shape" | "platform" | "idLength" | "padding" | "idChar";

export class SourceError extends Error {
  override name = "SourceError";
  constructor(
    readonly reason: SourceRefusal,
    message: string,
  ) {
    super(message);
  }
}

export type SourceLocator = { platform: Platform; id: string };

/** The one rule: a known platform name, then every id character in its alphabet, then exactly its id length. */
function locatorProblem(name: string, id: string): SourceError | undefined {
  if (!Object.hasOwn(PLATFORMS, name)) return new SourceError("platform", `unknown platform ${JSON.stringify(name)}`);
  const platform = name as Platform;
  const { allows, idLength } = PLATFORMS[platform];
  for (let i = 0; i < id.length; i++)
    if (!allows(id.charCodeAt(i)))
      return new SourceError("idChar", `${platform} id character ${i} is not allowed: ${JSON.stringify(id)}`);
  if (id.length !== idLength)
    return new SourceError("idLength", `${platform} id must be ${idLength} characters, got ${id.length}`);
  return undefined;
}

/**
 * The JSON form, as a Reading carries it. A shape failure is zod's own issue; a refused platform or id is one custom
 * issue whose `params.reason` is the SourceRefusal (sourceRefusal reads it back).
 */
export const SourceLocatorJson = z
  .strictObject({ platform: z.string(), id: z.string() })
  .transform((s, ctx): SourceLocator => {
    const problem = locatorProblem(s.platform, s.id);
    if (problem === undefined) return s as SourceLocator;
    const path = problem.reason === "platform" ? ["platform"] : ["id"];
    ctx.addIssue({ code: "custom", path, message: problem.message, params: { reason: problem.reason } });
    return z.NEVER;
  });

/** The refusal behind a SourceLocatorJson failure: the custom issue's reason, or "shape" when zod's own check failed. */
export function sourceRefusal(error: z.ZodError): SourceRefusal {
  for (const issue of error.issues) if (issue.code === "custom" && issue.params?.reason) return issue.params.reason;
  return "shape";
}

/** From the JSON form; throws SourceError. */
export function sourceFromJson(value: unknown): SourceLocator {
  const parsed = SourceLocatorJson.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new SourceError(sourceRefusal(parsed.error), `not a source locator: ${parsed.error.message}`);
}

function checked(name: string, id: string): SourceLocator {
  const problem = locatorProblem(name, id);
  if (problem !== undefined) throw problem;
  return { platform: name as Platform, id };
}

/** From the text form `<platform name>:<id>`. */
export function parseSource(text: string): SourceLocator {
  const at = text.indexOf(":");
  if (at < 0) throw new SourceError("separator", `a source is <platform>:<id>, got ${JSON.stringify(text)}`);
  return checked(text.slice(0, at), text.slice(at + 1));
}

/** The text form. */
export function formatSource(source: SourceLocator): string {
  const { platform, id } = checked(source.platform, source.id);
  return `${platform}:${id}`;
}

/** The binary form. */
export function encodeSource(source: SourceLocator): Uint8Array {
  const { platform, id } = checked(source.platform, source.id);
  const out = new Uint8Array(SOURCE_LEN);
  out[0] = PLATFORMS[platform].code;
  out[1] = id.length;
  for (let i = 0; i < id.length; i++) out[2 + i] = id.charCodeAt(i); // alphabets are ASCII
  return out;
}

/** From the binary form. */
export function decodeSource(bytes: Uint8Array): SourceLocator {
  if (bytes.length !== SOURCE_LEN)
    throw new SourceError("length", `a source is ${SOURCE_LEN} bytes, got ${bytes.length}`);
  const platform = PLATFORM_NAMES.find((p) => PLATFORMS[p].code === bytes[0]);
  if (platform === undefined) throw new SourceError("platform", `unknown platform code ${bytes[0]}`);
  const idLen = bytes[1]!;
  if (idLen > SOURCE_ID_CAPACITY)
    throw new SourceError("idLength", `id_len ${idLen} exceeds the ${SOURCE_ID_CAPACITY}-byte id field`);
  const pad = bytes.subarray(2 + idLen).findIndex((b) => b !== 0);
  if (pad >= 0) throw new SourceError("padding", `id byte ${idLen + pad} after id_len ${idLen} is not zero`);
  // One character per byte, so a byte above 0x7f is a character in no alphabet.
  return checked(platform, String.fromCharCode(...bytes.subarray(2, 2 + idLen)));
}
