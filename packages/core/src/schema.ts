// Field types shared by the spec and reading schemas. Every number in a hashed document is a safe integer.

import { z } from "zod";

export const nat = z.int().min(0);
export const pos = z.int().min(1);
/** A frame coordinate or length in 1e-4 of the frame dimension. */
export const frameUnit = z.int().min(0).max(10_000);
/** A ratio or threshold in 1e-3. */
export const milli = z.int().min(0).max(1000);
export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, "lowercase hex sha256");
export const semver = z.string().regex(/^\d+\.\d+\.\d+$/, "major.minor.patch");
const base58 = (min: number, max: number) =>
  z.string().regex(new RegExp(`^[1-9A-HJ-NP-Za-km-z]{${min},${max}}$`), "base58");
export const pubkey = base58(32, 44);
export const signature = base58(64, 88);

/** Strictly ascending numbers (also rules out duplicates). */
export const ascending = (xs: readonly number[]) => xs.every((x, i) => i === 0 || x > xs[i - 1]!);
/** Strictly ascending strings by UTF-16 code units (sorted, no duplicates). */
export const sortedUnique = (xs: readonly string[]) => xs.every((x, i) => i === 0 || x > xs[i - 1]!);
