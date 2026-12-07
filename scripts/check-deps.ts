// Fail unless each pinned Solana JS package resolves to exactly one installed copy in the pinned major line.
// The pm-AMM SDK and Anchor's TS client need web3.js v1 and spl-token 0.4; a second copy (e.g. web3.js v3 pulled in
// transitively) splits PublicKey/Connection classes and breaks instanceof checks at runtime.
//
//   bun scripts/check-deps.ts

import { Glob } from "bun";
import { realpath } from "node:fs/promises";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PINNED: Record<string, RegExp> = {
  "@solana/web3.js": /^1\.(9[8-9]|\d{3,})\./,
  "@solana/spl-token": /^0\.4\./,
};

// Only this checkout's dependency trees: the root and each workspace package. Other worktrees (.claude/worktrees)
// and spikes/ have their own installs and are not this build's dependencies.
const TREES = ["node_modules", "packages/*/node_modules", "operators/*/node_modules", "product/*/node_modules"];

let bad = false;
for (const [name, line] of Object.entries(PINNED)) {
  // bun's isolated linker reaches one installed copy through several symlinked paths: count real directories.
  const copies = new Map<string, string>();
  for (const tree of TREES)
    for await (const path of new Glob(`${tree}/**/${name}/package.json`).scan({
      cwd: ROOT,
      dot: true,
      followSymlinks: false,
    }))
      copies.set(await realpath(join(ROOT, path)), path);
  const versions = await Promise.all(
    [...copies].map(async ([real, p]) => `${(await Bun.file(real).json()).version} (${p})`),
  );
  const off = versions.filter((v) => !line.test(v));
  if (copies.size > 1 || off.length) {
    bad = true;
    console.error(
      `${name}: ${copies.size} copies${off.length ? `, outside ${line}` : ""}:\n  ${versions.join("\n  ")}`,
    );
  } else console.log(`ok ${name}: ${versions[0] ?? "not installed"}`);
}
process.exit(bad ? 1 : 0);
