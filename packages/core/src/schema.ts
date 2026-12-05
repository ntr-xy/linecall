// Field types shared by the spec and reading schemas. Every number in a hashed document is a safe integer.

import { base58 } from "@scure/base";
import { z } from "zod";

/** A safe integer of either sign. */
export const int = z.int();
export const nat = z.int().min(0);
export const pos = z.int().min(1);
/** A frame coordinate or length in 1e-4 of the frame dimension. */
export const frameUnit = z.int().min(0).max(10_000);
/** A ratio or threshold in 1e-3. */
export const milli = z.int().min(0).max(1000);
export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, "lowercase hex sha256");
export const semver = z.string().regex(/^\d+\.\d+\.\d+$/, "major.minor.patch");

/** Base58 that decodes to exactly `length` bytes (canonical: re-encoding gives the same string). */
const base58Bytes = (length: number, what: string) =>
  z.string().refine((s) => {
    try {
      const b = base58.decode(s);
      return b.length === length && base58.encode(b) === s;
    } catch {
      return false;
    }
  }, `base58 ${what} of ${length} bytes`);
export const pubkey = base58Bytes(32, "public key");
export const signature = base58Bytes(64, "signature");

/** Strictly ascending numbers (also rules out duplicates). */
export const ascending = (xs: readonly number[]) => xs.every((x, i) => i === 0 || x > xs[i - 1]!);
/** Strictly ascending strings by UTF-16 code units (sorted, no duplicates). */
export const sortedUnique = (xs: readonly string[]) => xs.every((x, i) => i === 0 || x > xs[i - 1]!);
