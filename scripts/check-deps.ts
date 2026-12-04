// Fail unless each pinned Solana JS package resolves to exactly one installed copy in the pinned major line.
// The pm-AMM SDK and Anchor's TS client need web3.js v1 and spl-token 0.4; a second copy (e.g. web3.js v3 pulled in
// transitively) splits PublicKey/Connection classes and breaks instanceof checks at runtime.
//
//   bun scripts/check-deps.ts

import { Glob } from "bun";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PINNED: Record<string, RegExp> = {
  "@solana/web3.js": /^1\.(9[8-9]|\d{3,})\./,
  "@solana/spl-token": /^0\.4\./,
};

let bad = false;
for (const [name, line] of Object.entries(PINNED)) {
  const copies: string[] = [];
  for await (const path of new Glob(`**/node_modules/${name}/package.json`).scan({
    cwd: ROOT,
    dot: true,
    followSymlinks: false,
  }))
    if (!path.startsWith("spikes/")) copies.push(path);
  const versions = await Promise.all(
    copies.map(async (p) => `${(await Bun.file(join(ROOT, p)).json()).version} (${p})`),
  );
  const off = versions.filter((v) => !line.test(v));
  if (copies.length > 1 || off.length) {
    bad = true;
    console.error(
      `${name}: ${copies.length} copies${off.length ? `, outside ${line}` : ""}:\n  ${versions.join("\n  ")}`,
    );
  } else console.log(`ok ${name}: ${versions[0] ?? "not installed"}`);
}
process.exit(bad ? 1 : 0);
