// The API's JSON form of decoded chain values: public keys in base58, byte arrays in lowercase hex, integers that may
// exceed 2^53 (bigint) as decimal strings. One function, for stored events and responses alike.

import { toHex } from "@parallax/core";
import { PublicKey } from "@solana/web3.js";

export type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

export function toJson(v: unknown): Json {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  if (v instanceof PublicKey) return v.toBase58();
  if (v instanceof Uint8Array) return toHex(v);
  if (Array.isArray(v)) return v.map(toJson);
  if (typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toJson(x)]));
  throw new Error(`no JSON form for ${typeof v}`);
}
