// Pre-deploy check: does every program pinned in programs/pmamm-tests/pins.json still run the pinned bytes on its
// cluster? Compares the live programdata's sha256 and lastDeploySlot with the pins and fails on any drift (an upgrade
// of pm-AMM or Metaplex means the LiteSVM tests no longer describe what our deployment would call).
//
//   bun run verify-programs

import { rm } from "node:fs/promises";
import { dumpLive, liveDeploySlot, loadManifest } from "./lib/programs";

let drift = false;
for (const [name, entry] of Object.entries(await loadManifest())) {
  const slot = liveDeploySlot(entry);
  const dump = await dumpLive(entry);
  await rm(dump.path, { force: true });
  const problems = [
    ...(dump.sha256 === entry.sha256 ? [] : [`sha256 ${dump.sha256}, pinned ${entry.sha256}`]),
    ...(slot === entry.deploySlot ? [] : [`deployed at slot ${slot}, pinned ${entry.deploySlot}`]),
  ];
  if (problems.length) {
    drift = true;
    console.error(`DRIFT    ${name} ${entry.programId} on ${entry.cluster}: ${problems.join("; ")}`);
  } else console.log(`ok       ${name} ${entry.programId} on ${entry.cluster} (slot ${slot})`);
}
process.exit(drift ? 1 : 0);
