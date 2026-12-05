// Specs built from templates and views: every committed lock rebuilds to its hashes from the committed templates, and
// build-specs refuses a calibration report that cannot give the deployment's specs (a synthetic final report here).

import { describe, expect, test } from "bun:test";
import { decodeSpec, type Spec } from "@parallax/core";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAppearance, edgeMap, encodeAimReference } from "../src/edge-alignment";
import { encodeMask, encodeReference, features } from "../src/sobel-orientation";
import {
  BuildRefusal,
  buildSpecs,
  lockOf,
  SpecsLock,
  SpecTemplates,
  viewsFromReport,
  type ReportForBuild,
} from "../src/spec-build";
import { storeBlob } from "../src/view";
import { AIM_TOLERANCE } from "../src/view-calibration";
import { DECISIONS_FILE, recordedProtocolHashes } from "../src/view-calibration-protocol";
import { REPO, TEMPLATES_FILE } from "./fixtures";
import { scene } from "./support/scene";

const TEMPLATES = SpecTemplates.parse(await Bun.file(TEMPLATES_FILE).json());
const RECORDED = recordedProtocolHashes(await Bun.file(DECISIONS_FILE).text());
const LOCKS = ["packages/engine/calibration/specs.lock.json", "packages/engine/test/specs/lock.json"];
const TOKYO = "ErHJBXTmm2Q";

describe("every committed lock rebuilds from the committed templates", () => {
  test("the test fixture lock exists (the calibrated one once calibration has run)", async () => {
    expect(await Bun.file(join(REPO, LOCKS[1]!)).exists()).toBe(true);
  });
  for (const path of LOCKS)
    test(path, async () => {
      const file = Bun.file(join(REPO, path));
      if (!(await file.exists())) return; // the calibrated lock: written by build-specs.ts after calibration
      const lock = SpecsLock.parse(await file.json());
      const views = new Map(lock.specs.map((s) => [s.camera, s.view]));
      const built = buildSpecs(TEMPLATES, views);
      expect(lockOf(lock.dir, built)).toEqual(lock);
      for (const b of built) {
        const stored = decodeSpec(await Bun.file(join(REPO, lock.dir, `${b.encoded.hash}.json`)).bytes());
        expect(stored.bytes).toEqual(b.encoded.bytes);
        const { identity, aim } = b.encoded.spec.view;
        for (const sha of [identity.mask, identity.reference, aim.reference])
          expect(await Bun.file(join(REPO, lock.dir, "blobs", `${sha}.bin`)).exists()).toBe(true);
      }
    });
});

describe("a final report gives every template its camera's view, or is refused", () => {
  const view: Spec["view"] = {
    identity: { kind: "sobel_orientation_v1", mask: "a".repeat(64), reference: "b".repeat(64), threshold: 700 },
    aim: { kind: "edge_alignment_v1", reference: "c".repeat(64), ...AIM_TOLERANCE },
  };
  const t = TEMPLATES[0]!;
  const report = (): ReportForBuild => ({
    status: "final",
    protocol: { sha256: RECORDED.at(-1)! },
    read: structuredClone({ rung: t.spec.source.rung, decode: t.spec.decode }),
    cameras: [
      { name: "Tokyo", video: TOKYO, view },
      { name: "Jackson", video: "3MUS7A8OTXo", view: null },
    ],
  });
  const refused = (change: (r: ReportForBuild) => void, why: RegExp) => {
    const r = report();
    change(r);
    expect(() => viewsFromReport(r, RECORDED, TEMPLATES)).toThrow(BuildRefusal);
    expect(() => viewsFromReport(r, RECORDED, TEMPLATES)).toThrow(why);
  };

  test("a final report under the last recorded protocol, read as the templates read", () => {
    const views = viewsFromReport(report(), RECORDED, TEMPLATES);
    expect([...views]).toEqual([[TOKYO, view]]);
    const built = buildSpecs(TEMPLATES, views);
    expect(built.map((b) => b.name)).toEqual(TEMPLATES.map((x) => x.name));
    for (const b of built) expect(b.encoded.spec.view).toEqual(view);
  });

  test("refused: provisional, an earlier protocol, another rung or decode, a camera absent or failed", () => {
    refused((r) => (r.status = "provisional"), /the report is provisional, not final/);
    refused((r) => (r.protocol.sha256 = RECORDED.at(-2)!), /is not the last recorded one/);
    refused((r) => (r.read.rung.height = 1080), /reads .*; the report read/);
    refused((r) => (r.read.decode.sampleEvery = 2), /reads .*; the report read/);
    refused((r) => (r.cameras = r.cameras.slice(1)), /the report has no camera ErHJBXTmm2Q/);
    refused((r) => (r.cameras[0]!.view = null), /camera Tokyo did not pass both checks/);
  });

  test("a template whose camera has no view is not built", () => {
    expect(() => buildSpecs(TEMPLATES, new Map())).toThrow(/no view for camera ErHJBXTmm2Q/);
  });
});

describe("build-specs.ts", () => {
  const W = 1280;
  const H = 720;
  const TOOL = join(import.meta.dir, "../scripts/build-specs.ts");
  const run = async (args: string[]) => {
    const p = Bun.spawn(["bun", TOOL, ...args], { stdout: "pipe", stderr: "pipe", cwd: REPO });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { out, err, code };
  };
  /** Real blobs of a synthetic scene in `dir`, and the view pinning them. */
  const blobs = async (dir: string, threshold = 700): Promise<Spec["view"]> => {
    const f = features(scene(7), W, H);
    const mask = Array.from({ length: f.length / 8 }, (_, c) => f.subarray(c * 8, c * 8 + 8).some((v) => v > 0));
    return {
      identity: {
        kind: "sobel_orientation_v1",
        mask: await storeBlob(dir, encodeMask(mask)),
        reference: await storeBlob(dir, encodeReference(f)),
        threshold,
      },
      aim: {
        kind: "edge_alignment_v1",
        reference: await storeBlob(
          dir,
          encodeAimReference([buildAppearance([edgeMap(scene(7), W, H)], new Array(mask.length).fill(true))]),
        ),
        ...AIM_TOLERANCE,
      },
    };
  };
  const report = (view: Spec["view"] | null, status = "final") => ({
    status,
    protocol: { sha256: RECORDED.at(-1)! },
    read: { rung: TEMPLATES[0]!.spec.source.rung, decode: TEMPLATES[0]!.spec.decode },
    cameras: [{ name: "Tokyo", video: TOKYO, view }],
  });

  test("refuses a provisional report (exit 65) and blobs a kind may not pin (exit 78), writing nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-build-"));
    const out = join(dir, "specs");
    const view = await blobs(dir);
    await Bun.write(join(dir, "provisional.json"), JSON.stringify(report(view, "provisional")));
    const p = await run(["--report", join(dir, "provisional.json"), "--blobs", dir, "--out", out]);
    expect([p.code, p.out]).toEqual([65, ""]);
    expect(p.err).toMatch(/refusing: the report is provisional/);
    await Bun.write(
      join(dir, "zero.json"),
      JSON.stringify(report({ ...view, identity: { ...view.identity, threshold: 0 } })),
    );
    const z = await run(["--report", join(dir, "zero.json"), "--blobs", dir, "--out", out]);
    expect([z.code, z.out]).toEqual([78, ""]);
    expect(z.err).toMatch(/threshold must be 1\.\.1000, not 0/);
    await Bun.write(join(dir, "absent.json"), JSON.stringify(report(view)));
    const a = await run(["--report", join(dir, "absent.json"), "--blobs", join(dir, "nowhere"), "--out", out]);
    expect([a.code, a.out]).toEqual([78, ""]);
    expect(await Bun.file(join(out, "blobs")).exists()).toBe(false);
  });

  test("a final report: the specs, their blobs and a lock that rebuilds to them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-build-"));
    const out = join(dir, "specs");
    const view = await blobs(dir);
    await Bun.write(join(dir, "final.json"), JSON.stringify(report(view)));
    const lockFile = join(dir, "lock.json");
    const r = await run(["--report", join(dir, "final.json"), "--blobs", dir, "--out", out, "--lock", lockFile]);
    expect(r.code).toBe(0);
    const built = buildSpecs(TEMPLATES, new Map([[TOKYO, view]]));
    expect(r.out).toBe(built.map((b) => `${b.name}: ${b.encoded.hash}\n`).join(""));
    const lock = SpecsLock.parse(await Bun.file(lockFile).json());
    expect(lock).toEqual(lockOf(lock.dir, built));
    expect(join(REPO, lock.dir)).toBe(out);
    for (const b of built)
      expect(decodeSpec(await Bun.file(join(out, `${b.encoded.hash}.json`)).bytes())).toEqual(b.encoded);
    for (const sha of [view.identity.mask, view.identity.reference, view.aim.reference])
      expect(await Bun.file(join(out, "blobs", `${sha}.bin`)).exists()).toBe(true);
  });
});
