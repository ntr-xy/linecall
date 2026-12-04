// Local files the verifier trusts: key files no one else may read, and a data directory (salts, Readings) only its
// owner can open.

import { Keypair } from "@solana/web3.js";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** A keypair file (solana-keygen JSON), refused if its group or others have any access to it. */
export function loadKey(path: string): Keypair {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077)
    throw new Error(`refusing ${path}: mode ${mode.toString(8)} lets others read it; chmod 600 ${path}`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
}

/**
 * Creates `dir` (and parents) for the owner only, and tightens an existing one: the directory 0700 and the files
 * directly in it 0600. New files the process creates are private through its umask (set by the caller).
 */
export function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true }))
    chmodSync(join(dir, entry.name), entry.isDirectory() ? 0o700 : 0o600);
}
