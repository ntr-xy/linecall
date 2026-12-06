// The test fixture specs, until calibration produces the real ones: every template of calibration/spec-templates.json
// with an in-sample view of its camera built from its dev windows.
//
//   bun packages/engine/scripts/fixture-specs.ts --captures <spike capture root, e.g. spikes/s1-segments/out>
//
// Writes packages/engine/test/specs/<hash>.json, test/specs/blobs/<sha256>.bin and test/specs/lock.json (never specs/:
// these specs are never registered). A camera's dev windows are its golden windows (test/golden.json: Tokyo's three,
// pinned by sha256 and materialized) if it has any, else its `always` positives in the protocol file (Jackson: the
// 16:43 probe and the 17:29:55 dev window), read from --captures by calibration's own reader (captureWindow: the
// held-out refusals, every segment validated, the window's five pictures); both are declared positives of the camera.
// The view is built by the calibration protocol's own rules (TRACKER-DECISIONS.md, "view calibration protocol" and its
// amendments) over those windows:
//   identity  reference and mask from all three windows (calibrate, the camera's overlay cells excluded); threshold by
//             thresholdRule: P the least leave-one-window-out score, N the greatest score of the identity policy's
//             required negatives that need no other capture (its transforms of each window and its synthetic
//             pictures; the other-camera negatives need captures the fixtures do not have);
//   aim       one map per appearance group (the sun at each window's midpoint), the overlay mask, AIM_TOLERANCE.
// Refused unless every dev window then reads as matching (in-sample) through the engine's own view check.

import { trackingRange, viewMatches, type Spec } from "@parallax/core";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Deadline, READ_BUDGET_MS } from "../src/deadline";
import { FfmpegDecoder } from "../src/decode";
import { DirectorySource } from "../src/directory-source";
import { edgeMap } from "../src/edge-alignment";
import { features, windowScore } from "../src/sobel-orientation";
import { buildSpecs, lockOf, SpecTemplates } from "../src/spec-build";
import { IdentityAndAim, storeBlob, viewPictures } from "../src/view";
import {
  aimMask,
  aimReference,
  appearanceOf,
  calibrate,
  leaveOneOut,
  maskCells,
  midpoint,
  overlayCells,
  SYNTHETICS,
  sunElevation,
  thresholdRule,
  TRANSFORMS,
} from "../src/view-calibration";
import { viewOf } from "../src/view-calibration-camera";
import { captureWindow } from "../src/view-calibration-input";
import { parseProtocol, PROTOCOL_FILE } from "../src/view-calibration-protocol";
import { loadGoldenWindows, verifiedWindowDir } from "../test/fixtures";

const REPO = join(import.meta.dir, "../../..");
const OUT = join(import.meta.dir, "../test/specs");
const SELF_TEST = join(REPO, "vectors/mpegts/boston-4849211-itag95-whole.mpegts");
const log = (l: string) => process.stderr.write(`fixture-specs: ${l}\n`);
const { values } = parseArgs({ options: { captures: { type: "string" } } });

const templates = SpecTemplates.parse(
  await Bun.file(join(import.meta.dir, "../calibration/spec-templates.json")).json(),
);
const { protocol } = parseProtocol(await Bun.file(PROTOCOL_FILE).bytes());
const goldenWindows = await loadGoldenWindows();

const BLOBS = join(OUT, "blobs");
await rm(OUT, { recursive: true, force: true });
await mkdir(BLOBS, { recursive: true });

const views = new Map<string, Spec["view"]>();
for (const camera of new Set(templates.map((t) => t.camera))) {
  const target = protocol.targets.find((t) => t.video === camera);
  if (!target) throw new Error(`camera ${camera} is not a target of the protocol`);
  const mine = templates.filter((t) => t.camera === camera);
  const { source, window, decode } = mine[0]!.spec;
  for (const t of mine)
    if (!Bun.deepEquals([t.spec.source, t.spec.window, t.spec.decode], [source, window, decode]))
      throw new Error(`templates of camera ${camera} read its windows differently (${t.name})`);
  const { rung } = source;
  const [w, h] = [rung.width, rung.height];
  const decoder = await FfmpegDecoder.create(decode);
  await decoder.selfTest(await Bun.file(SELF_TEST).bytes());

  // The dev windows as the engine reads them: the tracking range's segments (a golden window) or the capture's span (a
  // declared positive), the view check's five pictures.
  const read: { name: string; pictures: Uint8Array[]; span: { startMs: number; endMs: number } }[] = [];
  const devs = goldenWindows.filter((g) => g.source.id === camera);
  for (const g of devs) {
    const capture = await DirectorySource.open(await verifiedWindowDir(g), g.source, rung);
    const range = trackingRange({ window }, g.startMs);
    const fetched = [];
    for (const s of await capture.plan(range)) fetched.push(await capture.fetch(s));
    const pictures = await viewPictures(fetched, rung, decoder, Deadline.after(READ_BUDGET_MS));
    read.push({ name: g.name, pictures, span: { startMs: range.beginMs, endMs: range.endMs } });
  }
  if (!devs.length) {
    if (!values.captures) throw new Error(`camera ${camera} has no golden window: its positives need --captures`);
    for (const p of target.positives.filter((x) => x.required === "always")) {
      const w = await captureWindow(join(values.captures, camera, p.start, p.capture), true, rung, decoder);
      if (w.video !== camera) throw new Error(`${w.path} is a capture of ${w.video}, not ${camera}`);
      read.push({ name: `${camera} ${p.start} ${p.capture}`, pictures: w.pictures, span: w.span! });
    }
  }
  if (read.length < 2) throw new Error(`camera ${camera} has ${read.length} dev windows; calibration needs two`);

  // Identity.
  const featuresOf = (pictures: readonly Uint8Array[]) => pictures.map((p) => features(p, w, h));
  const feats = read.map((r) => featuresOf(r.pictures));
  const excluded = overlayCells(target.overlays);
  const identity = calibrate(feats, excluded);
  const p = leaveOneOut(feats, excluded).map((l) => l.score);
  const required = new Set(protocol.policies.identity.required);
  const negatives = [
    ...read.flatMap((r) =>
      TRANSFORMS.filter((t) => required.has(t.name)).map((t) => ({
        name: `${t.name}: ${r.name}`,
        pictures: t.apply({ pictures: r.pictures, width: w, height: h, overlays: target.overlays }),
      })),
    ),
    ...SYNTHETICS.filter((s) => required.has(s.name)).map((s) => ({ name: s.name, pictures: s.frames(w, h) })),
  ].map((n) => ({ name: n.name, score: windowScore(featuresOf(n.pictures), identity.reference, identity.mask).score }));
  const verdict = thresholdRule(
    p,
    negatives.map((n) => n.score),
    maskCells(identity.mask),
  );
  log(`${target.name} identity: P ${p.join(", ")}; N ${JSON.stringify(negatives)}; ${JSON.stringify(verdict)}`);
  if (verdict.verdict !== "pass") throw new Error(`${target.name}: identity ${verdict.verdict}: ${verdict.why}`);

  // Aim.
  const aim = aimReference(
    read.map((r) => ({
      appearance: appearanceOf(sunElevation(target.location.lat, target.location.lon, midpoint(r.span))),
      maps: r.pictures.map((picture) => edgeMap(picture, w, h)),
    })),
    aimMask(target.overlays),
  );
  log(`${target.name} aim: appearances ${aim.appearances.join(", ")}`);

  const built = viewOf({
    identity: { mask: identity.mask, reference: identity.reference, threshold: verdict.threshold },
    aim: aim.reference,
  });
  views.set(camera, built.view);

  // In-sample: every dev window must read as matching through the engine's check.
  for (const b of built.blobs) await storeBlob(BLOBS, b);
  const check = await IdentityAndAim.load(built.view, rung, BLOBS);
  for (const r of read) {
    const view = check.score(r.pictures);
    log(`${r.name}: ${JSON.stringify(view)}`);
    if (!viewMatches(view)) throw new Error(`dev window ${r.name} does not match the fixture view in-sample`);
  }
}

const built = buildSpecs(templates, views);
for (const b of built) await Bun.write(join(OUT, `${b.encoded.hash}.json`), b.encoded.bytes);
const lock = lockOf("packages/engine/test/specs", null, built, []);
await Bun.write(join(OUT, "lock.json"), JSON.stringify(lock, null, 2) + "\n");
for (const b of built) console.log(`${b.name}: ${b.encoded.hash}`);
