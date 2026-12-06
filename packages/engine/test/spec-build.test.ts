// Specs built from templates and views: every committed lock agrees with the repository (verifyLock: the calibrated
// one's views re-derived from its committed final report, every spec rebuilt to its hash, no spec it does not name),
// and build-specs refuses a calibration report that cannot give the deployment's specs (a synthetic final report here).

import { describe, expect, test } from "bun:test";
import { decodeSpec, encodeSpec, type Spec } from "@parallax/core";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { buildAppearance, edgeMap, encodeAimReference } from "../src/edge-alignment";
import { encodeMask, encodeReference, features } from "../src/sobel-orientation";
import {
  BuildRefusal,
  buildSpecs,
  LockMismatch,
  lockOf,
  REPORT_FILE,
  SpecsLock,
  SpecTemplates,
  unlockedSpecs,
  shippedOf,
  verifyLock,
  viewsFromReport,
  type ProtocolBinding,
  type ReportForBuild,
} from "../src/spec-build";
import { storeBlob } from "../src/view";
import { AIM_TOLERANCE } from "../src/view-calibration";
import { DECISIONS_FILE, parseProtocol, PROTOCOL_FILE, recordedProtocolHashes } from "../src/view-calibration-protocol";
import { REPO, TEMPLATES_FILE } from "./fixtures";
import { scene } from "./support/scene";

const TEMPLATES = SpecTemplates.parse(await Bun.file(TEMPLATES_FILE).json());
const RECORDED = recordedProtocolHashes(await Bun.file(DECISIONS_FILE).text());
const PROTOCOL = await Bun.file(PROTOCOL_FILE).bytes();
const PROTOCOL_TEXT = new TextDecoder().decode(PROTOCOL);
const BOUND: ProtocolBinding = { recorded: RECORDED, protocol: PROTOCOL };
const CALIBRATED = "packages/engine/calibration/specs.lock.json";
const FIXTURES = "packages/engine/test/specs/lock.json";
const sha256Of = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const TOKYO = "ErHJBXTmm2Q";
const JACKSON = "3MUS7A8OTXo";

test("every template is of a protocol target camera and reads as the protocol reads (rung and decode)", () => {
  // Calibration reads every window with the protocol's `read`, and a final spec is built only from a template that
  // reads the same (viewsFromReport): a template of another rung or decode could never get a view.
  const { protocol } = parseProtocol(PROTOCOL);
  for (const t of TEMPLATES) {
    expect(
      protocol.targets.map((x) => x.video),
      t.name,
    ).toContain(t.camera);
    expect({ rung: t.spec.source.rung, decode: t.spec.decode }, t.name).toEqual(protocol.read);
  }
  expect(TEMPLATES.map((t) => t.name)).toContain("jackson-town-square");
});

describe("every committed lock agrees with the repository", () => {
  test("the test fixture lock: no report, its specs rebuild, its directory holds nothing else", async () => {
    const lock = await verifyLock(REPO, FIXTURES, TEMPLATES, BOUND);
    expect(lock.report).toBeNull();
  });

  test("the calibrated lock: views from its final report; specs/ holds nothing it does not name", async () => {
    if (!(await Bun.file(join(REPO, CALIBRATED)).exists())) {
      // Before build-specs.ts has run on the final report: specs/ holds superseded specs only.
      expect(await unlockedSpecs(join(REPO, "specs"), new Set())).toEqual([]);
      return;
    }
    const lock = await verifyLock(REPO, CALIBRATED, TEMPLATES, BOUND);
    expect(lock.dir).toBe("specs");
    expect(lock.report?.path).toBe(join(dirname(CALIBRATED), REPORT_FILE));
  });
});

describe("a final report gives each template its camera's view, if it has one, or is refused", () => {
  const view: Spec["view"] = {
    identity: { kind: "sobel_orientation_v1", mask: "a".repeat(64), reference: "b".repeat(64), threshold: 700 },
    aim: { kind: "edge_alignment_v1", reference: "c".repeat(64), ...AIM_TOLERANCE },
  };
  const jacksonView: Spec["view"] = {
    identity: { ...view.identity, mask: "d".repeat(64), reference: "e".repeat(64) },
    aim: { ...view.aim, reference: "f".repeat(64) },
  };
  const t = TEMPLATES[0]!;
  const report = (): ReportForBuild => ({
    status: "final",
    protocol: { sha256: RECORDED.at(-1)!, text: PROTOCOL_TEXT },
    read: structuredClone({ rung: t.spec.source.rung, decode: t.spec.decode }),
    cameras: [
      { name: "Tokyo", video: TOKYO, view },
      { name: "Jackson", video: JACKSON, view: jacksonView },
    ],
  });
  const refused = (change: (r: ReportForBuild) => void, why: RegExp, bound = BOUND) => {
    const r = report();
    change(r);
    expect(() => viewsFromReport(r, bound, TEMPLATES)).toThrow(BuildRefusal);
    expect(() => viewsFromReport(r, bound, TEMPLATES)).toThrow(why);
  };

  test("a final report under the last recorded protocol, read as the templates read", () => {
    const views = viewsFromReport(report(), BOUND, TEMPLATES);
    expect([...views]).toEqual([
      [TOKYO, view],
      [JACKSON, jacksonView],
    ]);
    const built = buildSpecs(TEMPLATES, views);
    expect(built.map((b) => b.name)).toEqual(TEMPLATES.map((x) => x.name));
    for (const b of built) expect(b.encoded.spec.view).toEqual(b.camera === TOKYO ? view : jacksonView);
  });

  test("refused: provisional, an earlier protocol, another rung or decode, a camera absent, no camera with a view", () => {
    refused((r) => (r.status = "provisional"), /the report is provisional, not final/);
    refused((r) => (r.protocol.sha256 = RECORDED.at(-2)!), /is not the last recorded one/);
    refused((r) => (r.read.rung.height = 1080), /reads .*; the report read/);
    refused((r) => (r.read.decode.sampleEvery = 2), /reads .*; the report read/);
    refused((r) => (r.cameras = r.cameras.slice(1)), /the report has no camera ErHJBXTmm2Q/);
    refused((r) => r.cameras.forEach((c) => (c.view = null)), /no template's camera passed both checks/);
  });

  test("a camera without a view: its templates are not built but locked as unshipped; the others are built", () => {
    const r = report();
    r.cameras[1]!.view = null;
    const views = viewsFromReport(r, BOUND, TEMPLATES);
    expect([...views.keys()]).toEqual([TOKYO]);
    const { shipped, unshipped } = shippedOf(TEMPLATES, views);
    expect(shipped.map((x) => x.name)).toEqual(["tokyo-yasukuni", "tokyo-yasukuni-640x640"]);
    expect(unshipped).toEqual([{ name: "jackson-town-square", camera: JACKSON }]);
    expect(buildSpecs(shipped, views).map((b) => b.name)).toEqual(["tokyo-yasukuni", "tokyo-yasukuni-640x640"]);
  });

  test("refused: an embedded protocol text that does not hash to its sha256, or is not the committed file", () => {
    // The committed text under a claimed sha256 it does not hash to (that sha256 recorded last).
    const claimed = "d".repeat(64);
    refused((r) => (r.protocol.sha256 = claimed), /embedded protocol text has sha256 [0-9a-f]{64}, not d{64}/, {
      recorded: [claimed],
      protocol: PROTOCOL,
    });
    // Another text under its own sha256 (recorded last): consistent, but not the committed protocol file.
    const other = PROTOCOL_TEXT.replace("}", ' , "x": 1 }');
    const otherSha = sha256Of(new TextEncoder().encode(other));
    refused(
      (r) => (r.protocol = { sha256: otherSha, text: other }),
      /embedded protocol text is not the committed protocol file/,
      { recorded: [otherSha], protocol: PROTOCOL },
    );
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
  const report = (view: Spec["view"] | null, status = "final", jackson: Spec["view"] | null = view) => ({
    status,
    protocol: { sha256: RECORDED.at(-1)!, text: PROTOCOL_TEXT },
    read: { rung: TEMPLATES[0]!.spec.source.rung, decode: TEMPLATES[0]!.spec.decode },
    cameras: [
      { name: "Tokyo", video: TOKYO, view },
      { name: "Jackson", video: JACKSON, view: jackson },
    ],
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

  /**
   * build-specs.ts run on a final report of a synthetic view (Jackson's null if `jacksonFails`): the temp directory,
   * its specs dir, lock and view.
   */
  const build = async (jacksonFails = false) => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-build-"));
    const out = join(dir, "specs");
    const view = await blobs(dir);
    await Bun.write(
      join(dir, "final.json"),
      JSON.stringify(report(view, "final", jacksonFails ? null : view), null, 2),
    );
    const lockFile = join(dir, "calibration", "lock.json");
    const r = await run(["--report", join(dir, "final.json"), "--blobs", dir, "--out", out, "--lock", lockFile]);
    return { dir, out, lockFile, view, r };
  };

  test("a final report: the specs, their blobs, the report and a lock that verifies against them", async () => {
    const { dir, out, lockFile, view, r } = await build();
    expect([r.code, r.err.includes("refusing")]).toEqual([0, false]);
    const built = buildSpecs(
      TEMPLATES,
      new Map([
        [TOKYO, view],
        [JACKSON, view],
      ]),
    );
    expect(r.out).toBe(built.map((b) => `${b.name}: ${b.encoded.hash}\n`).join(""));
    const lock = await verifyLock(REPO, relative(REPO, lockFile), TEMPLATES, BOUND);
    const reportBytes = await Bun.file(join(dir, "final.json")).bytes();
    expect(lock).toEqual(
      lockOf(
        relative(REPO, out),
        { path: relative(REPO, join(dir, "calibration", REPORT_FILE)), sha256: sha256Of(reportBytes) },
        built,
        [],
      ),
    );
    expect(await Bun.file(join(REPO, lock.report!.path)).bytes()).toEqual(reportBytes);
    for (const b of built)
      expect(decodeSpec(await Bun.file(join(out, `${b.encoded.hash}.json`)).bytes())).toEqual(b.encoded);
    for (const sha of [view.identity.mask, view.identity.reference, view.aim.reference])
      expect(await Bun.file(join(out, "blobs", `${sha}.bin`)).exists()).toBe(true);
    // The staging directories are gone: only what was renamed into place remains.
    expect((await readdir(dir)).filter((n) => n.startsWith("."))).toEqual([]);
    expect((await readdir(join(dir, "calibration"))).sort()).toEqual(["lock.json", REPORT_FILE]);
  });

  test("a lock no longer agreeing with the repository is refused: a changed report, a stray spec", async () => {
    const verify = (lockFile: string) => verifyLock(REPO, relative(REPO, lockFile), TEMPLATES, BOUND);
    // The committed report re-serialized: the same views, other bytes than the lock pins.
    const a = await build();
    const lockA = SpecsLock.parse(await Bun.file(a.lockFile).json());
    const reportA = join(REPO, lockA.report!.path);
    await Bun.write(reportA, JSON.stringify(await Bun.file(reportA).json()));
    await expect(verify(a.lockFile)).rejects.toThrow(/has sha256 [0-9a-f]{64}, not [0-9a-f]{64}/);
    // A report giving another view, its sha256 pinned anew: the lock's views are not the report's.
    const b = await build();
    const lockB = SpecsLock.parse(await Bun.file(b.lockFile).json());
    const reportB = join(REPO, lockB.report!.path);
    const other = await Bun.file(reportB).json();
    other.cameras[0].view.identity.threshold = b.view.identity.threshold + 1;
    await Bun.write(reportB, JSON.stringify(other));
    const repinned = { ...lockB, report: { ...lockB.report!, sha256: sha256Of(await Bun.file(reportB).bytes()) } };
    await Bun.write(b.lockFile, JSON.stringify(repinned));
    await expect(verify(b.lockFile)).rejects.toThrow(/does not give the lock's views/);
    // A spec the lock does not name, in its directory.
    const c = await build();
    await expect(verify(c.lockFile)).resolves.toBeDefined();
    const stray = encodeSpec({
      ...TEMPLATES[0]!.spec,
      view: { ...c.view, identity: { ...c.view.identity, threshold: 701 } },
    });
    await Bun.write(join(c.out, `${stray.hash}.json`), stray.bytes);
    await expect(verify(c.lockFile)).rejects.toThrow(LockMismatch);
    await expect(verify(c.lockFile)).rejects.toThrow(
      new RegExp(`holds files the lock does not name: ${stray.hash}\\.json`),
    );
  });
  test("a camera without a view: build-specs builds the others and locks its templates as unshipped", async () => {
    const { out, lockFile, view, r } = await build(true);
    expect([r.code, r.err.includes("refusing")]).toEqual([0, false]);
    const built = buildSpecs(TEMPLATES.slice(0, 2), new Map([[TOKYO, view]]));
    expect(r.out).toBe(
      built.map((b) => `${b.name}: ${b.encoded.hash}\n`).join("") +
        `jackson-town-square: not built (camera ${JACKSON} has no view): not shipped\n`,
    );
    const verify = () => verifyLock(REPO, relative(REPO, lockFile), TEMPLATES, BOUND);
    const lock = await verify();
    expect(lock.specs.map((x) => x.name)).toEqual(["tokyo-yasukuni", "tokyo-yasukuni-640x640"]);
    expect(lock.unshipped).toEqual([{ name: "jackson-town-square", camera: JACKSON }]);
    expect((await readdir(out)).filter((n) => n.endsWith(".json")).length).toBe(2);
    // The unshipped set is the report's: a lock claiming Jackson shipped, or Tokyo's comparator unshipped, is refused.
    await Bun.write(lockFile, JSON.stringify({ ...lock, unshipped: [] }));
    await expect(verify()).rejects.toThrow(/does not give the lock's views and unshipped templates/);
    const extra = [...lock.unshipped, { name: "tokyo-yasukuni-640x640", camera: TOKYO }];
    await Bun.write(lockFile, JSON.stringify({ ...lock, unshipped: extra }));
    await expect(verify()).rejects.toThrow(/does not give the lock's views and unshipped templates/);
  });

  test("a lock without a report: its unshipped templates are exactly those without a locked spec", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parallax-lock-"));
    const fixture = SpecsLock.parse(await Bun.file(join(REPO, FIXTURES)).json());
    const copy = async (lock: SpecsLock) => {
      // The fixture lock beside its own specs: a copy of its directory under the temp dir.
      const specsDir = join(dir, "specs");
      await Bun.$`cp -R ${join(REPO, fixture.dir)} ${specsDir}`.quiet();
      await Bun.$`rm -f ${join(specsDir, "lock.json")}`.quiet();
      const file = join(specsDir, "lock.json");
      await Bun.write(file, JSON.stringify({ ...lock, dir: relative(REPO, specsDir) }));
      return relative(REPO, file);
    };
    const claimed = await copy({ ...fixture, unshipped: [{ name: "jackson-town-square", camera: JACKSON }] });
    await expect(verifyLock(REPO, claimed, TEMPLATES, BOUND)).rejects.toThrow(
      /the lock's specs and unshipped templates do not rebuild/,
    );
  });
});
