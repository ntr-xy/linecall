// Materialize programs/pmamm-tests/pins.json into programs/pmamm-tests/bin/<name>.so for the LiteSVM tests. Bytes come
// from the content-addressed cache (scripts/lib/programs.ts: CACHE_DIR/<sha256>); only a program never cached on this
// machine is dumped from its cluster, and only bytes matching the pin are admitted. Once cached, this never touches the
// network. Dumps are gitignored; their hashes, and the hashes of the vendored IDLs, are not.
//
//   bun scripts/fetch-programs.ts

import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { admitToCache, cachePath, dumpLive, loadManifest, ROOT, sha256File } from "./lib/programs";

const OUT = join(ROOT, "programs/pmamm-tests/bin");
await mkdir(OUT, { recursive: true });

for (const [name, entry] of Object.entries(await loadManifest())) {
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
  if ((await sha256File(cachePath(entry.sha256))) !== entry.sha256) {
    console.log(`dumping  ${name} ${entry.programId} from ${entry.cluster} (not in ${cachePath(entry.sha256)})`);
    const dump = await dumpLive(entry);
    if (dump.sha256 !== entry.sha256) {
      await rm(dump.path, { force: true });
      throw new Error(
        `${name}: live ${entry.cluster} bytes are ${dump.sha256}, pinned ${entry.sha256}; the pinned bytes are not ` +
          `cached on this machine (run bun run verify-programs)`,
      );
    }
    await admitToCache(dump.path, entry.sha256);
  }
  await Bun.write(`${dest}.part`, Bun.file(cachePath(entry.sha256)));
  await rename(`${dest}.part`, dest);
  console.log(`ok       ${name}.so (from cache)`);
}
