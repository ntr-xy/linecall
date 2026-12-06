// Build the deployment's specs from the final view calibration: every template of calibration/spec-templates.json
// whose camera has a view in the report, with that view (src/spec-build.ts); a template whose camera got no view is
// not built, and the lock lists it as unshipped. No spec is ever edited by hand.
//
//   bun packages/engine/scripts/build-specs.ts --report <calibration.json> --blobs <dir> [--out specs]
//       [--lock packages/engine/calibration/specs.lock.json]
//
// Refused (exit 65, nothing written) unless the report is final and was written under the protocol whose sha256
// TRACKER-DECISIONS.md records last, embeds that protocol's text hashing to the sha256 it claims and equal to the
// committed calibration/view-protocol.json, read its windows exactly as every template reads (rung and decode), has
// every template's camera, and at least one camera passed both checks; and unless every view's blobs are in --blobs with their pinned bytes and
// are what the kinds may pin (the engine's own loader: checkView, checkAim; exit 78 otherwise, as the engine would
// refuse them). Writes <out>/<hash>.json, <out>/blobs/<sha256>.bin, the report's bytes as REPORT_FILE beside the lock,
// and the lock (its `dir` is --out and its `report` that copy with its sha256, both relative to the repository).
// Everything is written first to staging directories beside its destination and only then renamed into place, the
// content-addressed specs and blobs first and the lock last, so a failed build leaves nothing and an interrupted one
// at most content-addressed files no lock names (which the repository test flags). Deterministic: the same report and
// blobs give the same bytes.

import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { EngineRefusal } from "../src/errors";
import {
  BuildRefusal,
  buildSpecs,
  lockOf,
  REPORT_FILE,
  ReportForBuild,
  shippedOf,
  SpecTemplates,
  viewsFromReport,
} from "../src/spec-build";
import { IdentityAndAim, loadBlob, storeBlob } from "../src/view";
import { DECISIONS_FILE, PROTOCOL_FILE, recordedProtocolHashes } from "../src/view-calibration-protocol";

const REPO = resolve(import.meta.dir, "../../..");
const TEMPLATES = join(import.meta.dir, "../calibration/spec-templates.json");

const { values } = parseArgs({
  options: {
    report: { type: "string" },
    blobs: { type: "string" },
    out: { type: "string", default: join(REPO, "specs") },
    lock: { type: "string", default: join(import.meta.dir, "../calibration/specs.lock.json") },
  },
});
if (!values.report || !values.blobs) {
  console.error("usage: build-specs.ts --report <calibration.json> --blobs <dir> [--out <specs dir>] [--lock <file>]");
  process.exit(64);
}
const out = resolve(values.out!);
const lockFile = resolve(values.lock!);
const reportFile = join(dirname(lockFile), REPORT_FILE);
const staging: string[] = [];
try {
  const templates = SpecTemplates.parse(await Bun.file(TEMPLATES).json());
  const reportBytes = await Bun.file(values.report).bytes();
  const report = ReportForBuild.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(reportBytes)));
  const views = viewsFromReport(
    report,
    {
      recorded: recordedProtocolHashes(await Bun.file(DECISIONS_FILE).text()),
      protocol: await Bun.file(PROTOCOL_FILE).bytes(),
    },
    templates,
  );
  // Every blob loads with its pinned bytes and is what its kind may pin: the engine's own loader.
  for (const [camera, view] of views) {
    await IdentityAndAim.load(view, report.read.rung, values.blobs);
    console.error(`camera ${camera}: blobs check`);
  }
  const { shipped, unshipped } = shippedOf(templates, views);
  const built = buildSpecs(shipped, views);
  const reportSha256 = new Bun.CryptoHasher("sha256").update(reportBytes).digest("hex");
  const lock = lockOf(
    relative(REPO, out),
    { path: relative(REPO, reportFile), sha256: reportSha256 },
    built,
    unshipped,
  );

  // Staged beside each destination (one filesystem, so each rename is atomic).
  await mkdir(dirname(out), { recursive: true });
  await mkdir(dirname(lockFile), { recursive: true });
  const specsStage = await mkdtemp(join(dirname(out), ".build-specs-"));
  staging.push(specsStage);
  const lockStage = await mkdtemp(join(dirname(lockFile), ".build-specs-"));
  staging.push(lockStage);
  for (const b of built) {
    await Bun.write(join(specsStage, `${b.encoded.hash}.json`), b.encoded.bytes);
    const { identity, aim } = b.encoded.spec.view;
    for (const sha of [identity.mask, identity.reference, aim.reference])
      await storeBlob(join(specsStage, "blobs"), await loadBlob(values.blobs, sha));
  }
  await Bun.write(join(lockStage, REPORT_FILE), reportBytes);
  await Bun.write(join(lockStage, basename(lockFile)), JSON.stringify(lock, null, 2) + "\n");

  // Into place: the blobs, the specs naming them, the report, and last the lock naming all of them.
  await mkdir(join(out, "blobs"), { recursive: true });
  for (const name of await readdir(join(specsStage, "blobs")))
    await rename(join(specsStage, "blobs", name), join(out, "blobs", name));
  for (const b of built) await rename(join(specsStage, `${b.encoded.hash}.json`), join(out, `${b.encoded.hash}.json`));
  await rename(join(lockStage, REPORT_FILE), reportFile);
  await rename(join(lockStage, basename(lockFile)), lockFile);
  for (const b of built) console.log(`${b.name}: ${b.encoded.hash}`);
  for (const u of unshipped) console.log(`${u.name}: not built (camera ${u.camera} has no view): not shipped`);
  console.error(`wrote ${relative(REPO, lockFile)} and ${relative(REPO, reportFile)}`);
} catch (e) {
  if (e instanceof BuildRefusal) {
    console.error(`build-specs: refusing: ${e.message}`);
    process.exitCode = 65;
  } else if (e instanceof EngineRefusal) {
    console.error(`build-specs: refusing: ${e.message}`);
    process.exitCode = 78;
  } else throw e;
} finally {
  for (const dir of staging) await rm(dir, { recursive: true, force: true });
}
