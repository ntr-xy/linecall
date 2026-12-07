// Materialize models/manifest.json into models/: download or export every listed model that is missing or whose
// bytes don't match its sha256, verifying before the file is put in place. Models are gitignored; their hashes are not.
//
//   bun scripts/fetch-models.ts

import { mkdir, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { toHex } from "@parallax/core";
import { loadModelManifest } from "@parallax/core/models";

const MODELS = join(import.meta.dir, "../models");
const EXPORT = join(MODELS, "export");
const WEIGHTS = join(EXPORT, ".cache/weights");
const manifest = await loadModelManifest(MODELS);

async function sha256File(path: string): Promise<string | null> {
  const f = Bun.file(path);
  if (!(await f.exists())) return null;
  const h = new Bun.CryptoHasher("sha256");
  for await (const chunk of f.stream()) h.update(chunk);
  return toHex(h.digest());
}

/** Move `tmp` to `dest` iff its bytes hash to `sha256`; otherwise delete it and throw. */
async function putVerified(tmp: string, dest: string, sha256: string, how: string): Promise<void> {
  const got = await sha256File(tmp);
  if (got !== sha256) {
    await rm(tmp, { force: true });
    throw new Error(`${basename(dest)}: ${how} sha256 ${got}, manifest says ${sha256}`);
  }
  await rename(tmp, dest);
}

async function download(url: string, dest: string, sha256: string): Promise<void> {
  console.log(`fetching ${basename(dest)} from ${url}`);
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`);
  const tmp = `${dest}.part`;
  await Bun.write(tmp, res);
  await putVerified(tmp, dest, sha256, "downloaded");
}

for (const [sha256, entry] of Object.entries(manifest)) {
  const dest = join(MODELS, entry.file);
  if ((await sha256File(dest)) === sha256) {
    console.log(`ok       ${entry.file}`);
    continue;
  }
  switch (entry.source.kind) {
    case "url":
      await download(entry.source.url, dest, sha256);
      break;
    case "export": {
      const { recipe, weights } = entry.source;
      const pth = join(WEIGHTS, `${weights.sha256}.pth`);
      if ((await sha256File(pth)) !== weights.sha256) {
        await mkdir(WEIGHTS, { recursive: true });
        await download(weights.url, pth, weights.sha256);
      }
      console.log(`exporting ${entry.file} from ${recipe}`);
      const tmp = `${dest}.part`;
      const exporter = Bun.spawn(["bash", join(EXPORT, "export.sh"), join(MODELS, recipe), pth, tmp], {
        stdout: "inherit",
        stderr: "inherit",
      });
      const code = await exporter.exited;
      if (code !== 0) {
        await rm(tmp, { force: true });
        throw new Error(`${entry.file}: models/export/export.sh exited ${code}`);
      }
      await putVerified(tmp, dest, sha256, "exported");
      break;
    }
    default: {
      const unhandled: never = entry.source;
      throw new Error(`${entry.file}: no handler for source ${JSON.stringify(unhandled)}`);
    }
  }
  console.log(`ok       ${entry.file}`);
}
