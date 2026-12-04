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
//   the id  every character in the platform's alphabet, then the platform's length (idProblem, the one id rule).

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

export type SourceRefusal = "length" | "separator" | "platform" | "idLength" | "padding" | "idChar";

export class SourceError extends Error {
  override name = "SourceError";
  constructor(
    readonly reason: SourceRefusal,
    message: string,
  ) {
    super(message);
  }
}

/** The one id rule: every character in the platform's alphabet, then exactly the platform's length. */
function idProblem(platform: Platform, id: string): SourceError | undefined {
  const { allows, idLength } = PLATFORMS[platform];
  for (let i = 0; i < id.length; i++)
    if (!allows(id.charCodeAt(i)))
      return new SourceError("idChar", `${platform} id character ${i} is not allowed: ${JSON.stringify(id)}`);
  if (id.length !== idLength)
    return new SourceError("idLength", `${platform} id must be ${idLength} characters, got ${id.length}`);
  return undefined;
}

/** The JSON form, as a Reading carries it. */
export const SourceLocatorJson = z
  .strictObject({ platform: z.enum(PLATFORM_NAMES), id: z.string() })
  .superRefine((s, ctx) => {
    const problem = idProblem(s.platform, s.id);
    if (problem !== undefined) ctx.addIssue({ code: "custom", path: ["id"], message: problem.message });
  });
export type SourceLocator = z.infer<typeof SourceLocatorJson>;

function checked(name: string, id: string): SourceLocator {
  if (!Object.hasOwn(PLATFORMS, name)) throw new SourceError("platform", `unknown platform ${JSON.stringify(name)}`);
  const platform = name as Platform;
  const problem = idProblem(platform, id);
  if (problem !== undefined) throw problem;
  return { platform, id };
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
