// Materialize models/manifest.json into models/: download every listed model that is missing or whose bytes don't
// match its sha256, verifying before the file is put in place. Models are gitignored; their hashes are not.
//
//   bun scripts/fetch-models.ts

import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { loadModelManifest, toHex } from "@parallax/core";

const MODELS = join(import.meta.dir, "../models");
const manifest = await loadModelManifest(MODELS);

async function sha256File(path: string): Promise<string | null> {
  const f = Bun.file(path);
  if (!(await f.exists())) return null;
  const h = new Bun.CryptoHasher("sha256");
  for await (const chunk of f.stream()) h.update(chunk);
  return toHex(h.digest());
}

for (const [sha256, entry] of Object.entries(manifest)) {
  const dest = join(MODELS, entry.file);
  if ((await sha256File(dest)) === sha256) {
    console.log(`ok       ${entry.file}`);
    continue;
  }
  switch (entry.source.kind) {
    case "url": {
      console.log(`fetching ${entry.file} from ${entry.source.url}`);
      const res = await fetch(entry.source.url);
      if (!res.ok || !res.body) throw new Error(`${entry.source.url}: HTTP ${res.status}`);
      const tmp = `${dest}.part`;
      await Bun.write(tmp, res);
      const got = await sha256File(tmp);
      if (got !== sha256) {
        await rm(tmp, { force: true });
        throw new Error(`${entry.file}: downloaded sha256 ${got}, manifest says ${sha256}`);
      }
      await rename(tmp, dest);
      console.log(`ok       ${entry.file}`);
    }
  }
}
