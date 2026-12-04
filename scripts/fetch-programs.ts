// Materialize fixtures/programs.json into fixtures/programs/: dump every listed on-chain program that is missing or
// whose bytes don't match its sha256, verifying before the file is put in place. LiteSVM tests load these binaries.
// Dumps are gitignored; their hashes, and the hashes of the IDLs vendored next to them, are not.
//
//   bun scripts/fetch-programs.ts

import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { toHex } from "@parallax/core";

const ROOT = join(import.meta.dir, "..");
const OUT = join(ROOT, "fixtures/programs");
const SOLANA = join(ROOT, ".tools/bin/solana");

type Entry = {
  programId: string;
  cluster: "devnet" | "mainnet-beta";
  sha256: string;
  description: string;
  idl?: { path: string; sha256: string };
};
const manifest: Record<string, Entry> = await Bun.file(join(ROOT, "fixtures/programs.json")).json();

async function sha256File(path: string): Promise<string | null> {
  const f = Bun.file(path);
  if (!(await f.exists())) return null;
  const h = new Bun.CryptoHasher("sha256");
  for await (const chunk of f.stream()) h.update(chunk);
  return toHex(h.digest());
}

await mkdir(OUT, { recursive: true });
for (const [name, entry] of Object.entries(manifest)) {
  if (entry.idl) {
    const got = await sha256File(join(ROOT, entry.idl.path));
    if (got !== entry.idl.sha256)
      throw new Error(`${entry.idl.path}: sha256 ${got}, manifest says ${entry.idl.sha256}`);
  }
  const dest = join(OUT, `${name}.so`);
  if ((await sha256File(dest)) === entry.sha256) {
    console.log(`ok       ${name}.so`);
    continue;
  }
  console.log(`dumping  ${name} ${entry.programId} from ${entry.cluster}`);
  const tmp = `${dest}.part`;
  const dump = Bun.spawnSync([SOLANA, "program", "dump", "-u", entry.cluster, entry.programId, tmp], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (dump.exitCode !== 0) throw new Error(`solana program dump ${entry.programId} exited ${dump.exitCode}`);
  const got = await sha256File(tmp);
  if (got !== entry.sha256) {
    await rm(tmp, { force: true });
    throw new Error(`${name}: dumped sha256 ${got}, manifest says ${entry.sha256} (was the program upgraded?)`);
  }
  await rename(tmp, dest);
  console.log(`ok       ${name}.so`);
}
