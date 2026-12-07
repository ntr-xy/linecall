// Pinned on-chain program binaries (programs/pmamm-tests/pins.json): the manifest, a content-addressed local cache, and
// dumps from the cluster. Used by fetch-programs.ts (tests) and verify-programs.ts (pre-deploy drift check).

import { mkdir, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { toHex } from "@parallax/core";

export const ROOT = join(import.meta.dir, "../..");
const SOLANA = join(ROOT, ".tools/bin/solana");

export type PinnedProgram = {
  programId: string;
  cluster: "devnet" | "mainnet-beta";
  /** sha256 of the programdata ELF bytes `solana program dump` writes. */
  sha256: string;
  /** `lastDeploySlot` of the pinned deployment. */
  deploySlot: number;
  description: string;
  idl?: { path: string; sha256: string };
};

export async function loadManifest(): Promise<Record<string, PinnedProgram>> {
  return Bun.file(join(ROOT, "programs/pmamm-tests/pins.json")).json();
}

export async function sha256File(path: string): Promise<string | null> {
  const f = Bun.file(path);
  if (!(await f.exists())) return null;
  const h = new Bun.CryptoHasher("sha256");
  for await (const chunk of f.stream()) h.update(chunk);
  return toHex(h.digest());
}

/** Content-addressed store shared by every checkout on this machine: `<dir>/<sha256>` holds exactly those bytes. */
export const CACHE_DIR = join(
  process.env.PARALLAX_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "parallax"),
  "programs",
);

export function cachePath(sha256: string): string {
  return join(CACHE_DIR, sha256);
}

function run(args: string[]): string {
  const p = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${args.join(" ")} exited ${p.exitCode}: ${p.stderr.toString()}`);
  return p.stdout.toString();
}

/** Dump the program's live programdata from its cluster to a scratch file in the cache dir (not yet admitted under any
 * hash); returns the path and its sha256. */
export async function dumpLive(entry: PinnedProgram): Promise<{ path: string; sha256: string }> {
  await mkdir(CACHE_DIR, { recursive: true });
  const path = join(CACHE_DIR, `incoming-${entry.programId}-${process.pid}`);
  run([SOLANA, "program", "dump", "-u", entry.cluster, entry.programId, path]);
  return { path, sha256: (await sha256File(path))! };
}

/** The live deployment's `lastDeploySlot`. */
export function liveDeploySlot(entry: PinnedProgram): number {
  const shown = JSON.parse(run([SOLANA, "program", "show", "-u", entry.cluster, "--output", "json", entry.programId]));
  if (typeof shown.lastDeploySlot !== "number")
    throw new Error(`${entry.programId}: no lastDeploySlot in ${JSON.stringify(shown)}`);
  return shown.lastDeploySlot;
}

/** Admit a dump the caller has verified to hold `sha256` into the cache. */
export async function admitToCache(from: string, sha256: string): Promise<void> {
  await rename(from, cachePath(sha256));
}
