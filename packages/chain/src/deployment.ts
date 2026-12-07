// What anyone can check about how our programs are deployed, read from the chain: each program's upgradeable-loader
// ProgramData (the slot it was last deployed at, and who may upgrade it: nobody once it is immutable), and the IDL it
// published to the Program Metadata Program (what explorers decode its transactions with), compared with the IDL this
// checkout builds it with (idl/<name>.json).
//
// IDLs are published with Anchor 1.x's `anchor idl init`, which runs the Program Metadata Program's client
// (@solana-program/program-metadata 0.5.1): a canonical metadata account at the PDA of [program, seed "idl"], written
// by the program's upgrade authority. Its layout (that client's `getMetadataDecoder`, 96-byte header):
//   discriminator u8 (2: Metadata) | program 32 | authority 32 (zeroes: none) | mutable u8 | canonical u8 |
//   seed 16 (UTF-8, zero-padded) | encoding u8 | compression u8 | format u8 | data source u8 |
//   data length u32 + 5 bytes padding | data
// `anchor idl init` writes JSON, UTF-8, zlib-compressed, in the account itself. Any other encoding, format or data
// source is named in the result, never guessed at.

import { PublicKey } from "@solana/web3.js";
import type { AccountData, Chain } from "./chain";
import { BPF_LOADER_UPGRADEABLE, ORACLE_IDL, ORACLE_PROGRAM_ID, PMAMM_IDL, PMAMM_PROGRAM_ID } from "./programs";

/** The Program Metadata Program, which holds published IDLs (solana-program/program-metadata). */
export const PROGRAM_METADATA_PROGRAM_ID = new PublicKey("ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S");

/** The seed of a program's IDL in the Program Metadata Program. */
export const IDL_SEED = "idl";

/** Our programs, by their IDLs' names, each with the IDL this checkout builds it with. */
export const OUR_PROGRAMS: readonly { name: string; id: PublicKey; idl: unknown }[] = [
  { name: ORACLE_IDL.metadata.name, id: ORACLE_PROGRAM_ID, idl: ORACLE_IDL },
  { name: PMAMM_IDL.metadata.name, id: PMAMM_PROGRAM_ID, idl: PMAMM_IDL },
];

/** A metadata seed as the Program Metadata Program stores it: UTF-8, zero-padded to 16 bytes. */
function seedBytes(seed: string): Uint8Array {
  const utf8 = new TextEncoder().encode(seed);
  if (utf8.length > 16) throw new Error(`metadata seed "${seed}" is longer than 16 bytes`);
  const out = new Uint8Array(16);
  out.set(utf8);
  return out;
}

/** The canonical (upgrade-authority-written) metadata account of `program` for `seed` (the client's `findCanonicalPda`). */
export function canonicalMetadataAddress(program: PublicKey, seed: string = IDL_SEED): PublicKey {
  return PublicKey.findProgramAddressSync([program.toBytes(), seedBytes(seed)], PROGRAM_METADATA_PROGRAM_ID)[0];
}

// ---------------------------------------------------------------------------------------------------------------------
// The upgradeable loader's accounts (UpgradeableLoaderState, bincode: a u32 tag, then the variant).

/** A program account (tag 2) is its ProgramData's address and nothing else. */
const PROGRAM_ACCOUNT_LENGTH = 4 + 32;
/** ProgramData (tag 3): slot u64, upgrade authority Option<Pubkey> (1 + 32 bytes), then the program's binary. */
export const PROGRAM_DATA_HEADER_LENGTH = 4 + 8 + 1 + 32;

/** The ProgramData address of the upgradeable-loader program account `info` at `program`; throws if it is not one. */
export function programDataAddress(program: PublicKey, info: AccountData | null): PublicKey {
  const at = program.toBase58();
  if (!info) throw new Error(`no program at ${at}`);
  if (!info.owner.equals(BPF_LOADER_UPGRADEABLE) || !info.executable)
    throw new Error(`${at} is not a program of the upgradeable loader (owner ${info.owner.toBase58()})`);
  if (info.data.length !== PROGRAM_ACCOUNT_LENGTH || info.data.readUInt32LE(0) !== 2)
    throw new Error(`${at} is not an upgradeable-loader program account`);
  return new PublicKey(info.data.subarray(4, PROGRAM_ACCOUNT_LENGTH));
}

/**
 * The deploy slot and upgrade authority (null: immutable) from ProgramData `info` at `address` (at least its header);
 * throws if it is not ProgramData.
 */
export function programDataHeader(
  address: PublicKey,
  info: AccountData | null,
): { deploySlot: number; upgradeAuthority: PublicKey | null } {
  const at = address.toBase58();
  if (!info) throw new Error(`no ProgramData at ${at}`);
  if (!info.owner.equals(BPF_LOADER_UPGRADEABLE)) throw new Error(`${at} is not owned by the upgradeable loader`);
  if (info.data.length < PROGRAM_DATA_HEADER_LENGTH || info.data.readUInt32LE(0) !== 3)
    throw new Error(`${at} is not ProgramData`);
  const option = info.data[12];
  if (option !== 0 && option !== 1) throw new Error(`${at}: upgrade authority option byte ${option}`);
  return {
    deploySlot: Number(info.data.readBigUInt64LE(4)),
    upgradeAuthority: option === 1 ? new PublicKey(info.data.subarray(13, PROGRAM_DATA_HEADER_LENGTH)) : null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The Program Metadata Program's metadata accounts.

/** The header's enums, in their on-chain order (the client's Encoding, Compression, Format and DataSource). */
const ENCODINGS = ["none", "utf8", "base58", "base64"] as const;
const COMPRESSIONS = ["none", "gzip", "zlib"] as const;
const FORMATS = ["none", "json", "yaml", "toml"] as const;
const DATA_SOURCES = ["direct", "url", "external"] as const;
export const METADATA_HEADER_LENGTH = 96;

export type MetadataHeader = {
  program: PublicKey;
  /** A key that may write it besides the program's upgrade authority (for a canonical account); null: none. */
  authority: PublicKey | null;
  mutable: boolean;
  canonical: boolean;
  seed: string;
  encoding: (typeof ENCODINGS)[number];
  compression: (typeof COMPRESSIONS)[number];
  format: (typeof FORMATS)[number];
  dataSource: (typeof DATA_SOURCES)[number];
  /** The data's length; the account may be longer. */
  dataLength: number;
};

/** A metadata account that cannot be read as a published IDL; `message` says why. */
export class MetadataUnreadable extends Error {
  override name = "MetadataUnreadable";
}

const named = <T extends string>(what: string, names: readonly T[], byte: number | undefined): T => {
  const name = byte === undefined ? undefined : names[byte];
  if (name === undefined)
    throw new MetadataUnreadable(`${what} ${byte} is not one the Program Metadata Program defines`);
  return name;
};

/** A metadata account's header and data; throws MetadataUnreadable if `info` is not a metadata account. */
export function decodeMetadata(info: AccountData): { header: MetadataHeader; data: Uint8Array } {
  if (!info.owner.equals(PROGRAM_METADATA_PROGRAM_ID))
    throw new MetadataUnreadable(`owned by ${info.owner.toBase58()}, not the Program Metadata Program`);
  const d = info.data;
  if (d.length < METADATA_HEADER_LENGTH) throw new MetadataUnreadable(`${d.length} bytes, shorter than its header`);
  if (d[0] !== 2) throw new MetadataUnreadable(`account type ${d[0]}, not metadata (2)`);
  const authority = d.subarray(33, 65);
  const flag = (at: number, what: string) => {
    if (d[at] !== 0 && d[at] !== 1) throw new MetadataUnreadable(`${what} byte ${d[at]}`);
    return d[at] === 1;
  };
  const seed = d.subarray(67, 83);
  const end = seed.indexOf(0);
  const header: MetadataHeader = {
    program: new PublicKey(d.subarray(1, 33)),
    authority: authority.every((b) => b === 0) ? null : new PublicKey(authority),
    mutable: flag(65, "mutable"),
    canonical: flag(66, "canonical"),
    seed: new TextDecoder("utf-8", { fatal: true }).decode(end === -1 ? seed : seed.subarray(0, end)),
    encoding: named("encoding", ENCODINGS, d[83]),
    compression: named("compression", COMPRESSIONS, d[84]),
    format: named("format", FORMATS, d[85]),
    dataSource: named("data source", DATA_SOURCES, d[86]),
    dataLength: d.readUInt32LE(87),
  };
  const available = d.length - METADATA_HEADER_LENGTH;
  if (header.dataLength > available)
    throw new MetadataUnreadable(`its data length ${header.dataLength} exceeds the ${available} bytes it holds`);
  return { header, data: d.subarray(METADATA_HEADER_LENGTH, METADATA_HEADER_LENGTH + header.dataLength) };
}

async function decompress(data: Uint8Array, compression: MetadataHeader["compression"]): Promise<Uint8Array> {
  if (compression === "none") return data;
  // zlib is RFC 1950, which the Compression Streams standard calls "deflate". A Blob takes only views of an
  // ArrayBuffer, hence the copy.
  const stream = new Blob([Uint8Array.from(data)])
    .stream()
    .pipeThrough(new DecompressionStream(compression === "zlib" ? "deflate" : "gzip"));
  try {
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (e) {
    throw new MetadataUnreadable(`its ${compression} data does not decompress: ${e instanceof Error ? e.message : e}`);
  }
}

/**
 * The JSON document a metadata account holds in itself; throws MetadataUnreadable for anything else, naming what it
 * holds instead (content at a URL or in another account, which is not followed; a format or encoding other than JSON
 * text; data that does not decompress or parse).
 */
export async function metadataJson(info: AccountData): Promise<{ header: MetadataHeader; json: unknown }> {
  const { header, data } = decodeMetadata(info);
  if (header.dataSource !== "direct")
    throw new MetadataUnreadable(`its data source is ${header.dataSource}: the content is not in the account`);
  if (header.format !== "json") throw new MetadataUnreadable(`its format is ${header.format}, not json`);
  if (header.encoding !== "utf8") throw new MetadataUnreadable(`its encoding is ${header.encoding}, not utf8`);
  const bytes = await decompress(data, header.compression);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new MetadataUnreadable("its content is not valid UTF-8");
  }
  try {
    return { header, json: JSON.parse(text) };
  } catch (e) {
    throw new MetadataUnreadable(`its content is not JSON: ${e instanceof Error ? e.message : e}`);
  }
}

/** Whether two parsed JSON values are the same document (object keys in any order, arrays in order). */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => sameJson(v, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && sameJson((a as never)[k], (b as never)[k]));
}

export type IdlStatus = "matches" | "differs" | "missing" | "unreadable";

/** A program's published IDL as checked against `expected`. */
export type PublishedIdl = {
  metadataAddress: PublicKey;
} & (
  | { status: "matches" | "differs"; header: MetadataHeader }
  | { status: "missing" }
  | { status: "unreadable"; reason: string }
);

/**
 * The IDL of `program` published at `metadataAddress` (its account `info`), against `expected`: missing (no account),
 * unreadable (with why: not this program's canonical IDL, or not JSON held in the account), else whether it is the
 * same JSON document.
 */
export async function checkPublishedIdl(
  program: PublicKey,
  metadataAddress: PublicKey,
  info: AccountData | null,
  expected: unknown,
): Promise<PublishedIdl> {
  if (!info) return { metadataAddress, status: "missing" };
  try {
    const { header, json } = await metadataJson(info);
    if (!header.program.equals(program))
      throw new MetadataUnreadable(`it is the metadata of ${header.program.toBase58()}`);
    if (header.seed !== IDL_SEED || !header.canonical)
      throw new MetadataUnreadable(`it is ${header.canonical ? "canonical" : "non-canonical"} "${header.seed}"`);
    return { metadataAddress, status: sameJson(json, expected) ? "matches" : "differs", header };
  } catch (e) {
    if (e instanceof MetadataUnreadable) return { metadataAddress, status: "unreadable", reason: e.message };
    throw e;
  }
}

/** What anyone can check about one of our programs' deployment. */
export type ProgramDeployment = {
  name: string;
  id: PublicKey;
  programData: PublicKey;
  /** Who may upgrade the program; null: nobody (immutable). */
  upgradeAuthority: PublicKey | null;
  /** The slot it was last deployed (or upgraded) at. */
  deploySlot: number;
  idl: PublishedIdl;
};

/**
 * Each of our programs' deployment (OUR_PROGRAMS, in order), in two reads: the program and metadata accounts, then
 * the ProgramData headers (never the binaries). Throws if a program is not an upgradeable-loader program with its
 * ProgramData (the deployment itself cannot be read); an IDL that cannot be read is a status, not an error.
 */
export async function readDeployments(chain: Pick<Chain, "accounts" | "accountHeads">): Promise<ProgramDeployment[]> {
  const metadata = OUR_PROGRAMS.map((p) => canonicalMetadataAddress(p.id));
  const infos = await chain.accounts([...OUR_PROGRAMS.map((p) => p.id), ...metadata]);
  const programData = OUR_PROGRAMS.map((p, i) => programDataAddress(p.id, infos[i] ?? null));
  const heads = await chain.accountHeads(programData, PROGRAM_DATA_HEADER_LENGTH);
  return Promise.all(
    OUR_PROGRAMS.map(async (p, i) => ({
      name: p.name,
      id: p.id,
      programData: programData[i]!,
      ...programDataHeader(programData[i]!, heads[i] ?? null),
      idl: await checkPublishedIdl(p.id, metadata[i]!, infos[OUR_PROGRAMS.length + i] ?? null, p.idl),
    })),
  );
}
