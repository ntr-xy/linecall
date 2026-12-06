// The view calibration protocol as committed data (TRACKER-DECISIONS.md, "the protocol as committed data", amended
// after the provisional run of 6 Dec): the committed file and its recorded sha256, what the file declares, each check's
// policy, the operating hours, the held-out windows' group, the obstructed window's evidence, the manifest's plan and
// its refusals, a window checked against its declaration, and the tool's refusals before it scores anything. Held-out
// refusals here use synthetic files in a scratch directory only.

import { describe, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseHours } from "../../../apps/admin/src/hours";
import { HELD_OUT_FILE, HeldOutDeclaration } from "../src/scoring";
import { SpecTemplates } from "../src/spec-build";
import { sunElevation, SYNTHETICS, TRANSFORMS } from "../src/view-calibration";
import type { CalibrationWindow } from "../src/view-calibration-input";
import {
  bindProtocol,
  checkEvidence,
  checkHeldOutGroups,
  checkPolicies,
  checkWindow,
  DECISIONS_FILE,
  Manifest,
  ManifestRefusal,
  OBSTRUCTED,
  operatingHours,
  operatingOf,
  OTHER_CAMERAS,
  parseProtocol,
  planOf,
  PROTOCOL_FILE,
  ProtocolRefusal,
  recordedProtocolHashes,
  withinHours,
  windowId,
  type Protocol,
} from "../src/view-calibration-protocol";

const ROOT = join(import.meta.dir, "../../..");
const TOOL = join(import.meta.dir, "../scripts/calibrate-view.ts");
const PROTOCOL_BYTES = await Bun.file(PROTOCOL_FILE).bytes();
const { protocol: PROTOCOL, record: RECORD } = parseProtocol(PROTOCOL_BYTES);
const encode = (p: unknown) => new TextEncoder().encode(JSON.stringify(p));
/** A copy of the committed protocol to change. */
const copy = (): Protocol => structuredClone(PROTOCOL);
const TOKYO = "ErHJBXTmm2Q";
const JACKSON = "3MUS7A8OTXo";

/** A window's local path under `dir`: `<dir>/<video>/<start>/<capture>`, or `<dir>/westframes/<video>.ts`. */
const pathIn = (dir: string, d: { video: string; start?: string; capture?: string }) =>
  d.start === undefined ? join(dir, "westframes", `${d.video}.ts`) : join(dir, d.video, d.start, d.capture!);

/** A manifest of every declared window the status needs (provisional: the `always` positives), under `dir`. */
function manifestIn(dir: string, status: "provisional" | "final" = "provisional"): Manifest {
  const declared = [
    ...PROTOCOL.targets.flatMap((t) =>
      t.positives.filter((p) => status === "final" || p.required === "always").map((p) => ({ video: t.video, ...p })),
    ),
    ...PROTOCOL.otherCameras,
  ];
  return {
    protocol: RECORD.sha256,
    status,
    windows: Object.fromEntries(declared.map((d) => [windowId(d), pathIn(dir, d)])),
  };
}

describe("the committed protocol file", () => {
  test("its sha256 is the one TRACKER-DECISIONS.md records", async () => {
    expect(recordedProtocolHashes(await Bun.file(DECISIONS_FILE).text()).at(-1)).toBe(RECORD.sha256);
    expect(RECORD.sha256).toBe(new Bun.CryptoHasher("sha256").update(PROTOCOL_BYTES).digest("hex"));
  });

  test("the protocol before the amendment of 6 Dec binds no more: a manifest or file of it is refused", async () => {
    const recorded = recordedProtocolHashes(await Bun.file(DECISIONS_FILE).text());
    const before = "a73e6d29b04a05f7abf145ff924e6f4599d3f4f33715751d1019aae8172bd5db";
    expect(recorded.slice(-2)).toEqual([before, RECORD.sha256]);
    expect(() => bindProtocol(RECORD.sha256, recorded, before)).toThrow(/the manifest names protocol a73e/);
    expect(() => bindProtocol(before, recorded, before)).toThrow(/is not the one TRACKER-DECISIONS.md records/);
  });

  test("it declares the two target cameras, their locations and overlays, and no held-out window", () => {
    expect(
      PROTOCOL.targets.map((t) => [t.video, t.location, t.overlays.map(({ x, y, w, h }) => [x, y, w, h])]),
    ).toEqual([
      [TOKYO, { lat: 35.694, lon: 139.703 }, [[0, 0, 24, 20]]],
      [JACKSON, { lat: 43.4799, lon: -110.7624 }, [[0, 0, 160, 5]]],
    ]);
    const ids = [
      ...PROTOCOL.targets.flatMap((t) => t.positives.map((p) => windowId({ video: t.video, ...p }))),
      ...PROTOCOL.otherCameras.map(windowId),
    ];
    // The sealed windows (spikes/FINDINGS.md): Tokyo 11:00, 12:00, 14:00, 15:00Z and Jackson 19:00, 20:00Z on 4 Dec.
    const sealed = ["10:59:55", "11:59:55", "13:59:55", "14:59:55", "18:59:55", "19:59:55"];
    for (const id of ids) {
      expect(id.toLowerCase()).not.toContain("heldout");
      for (const t of sealed) expect(id).not.toContain(`2026-12-04T${t}`);
    }
    const count = (video: string, required: string) =>
      PROTOCOL.targets.find((t) => t.video === video)!.positives.filter((p) => p.required === required).length;
    expect([count(TOKYO, "always"), count(TOKYO, "final"), count(JACKSON, "always"), count(JACKSON, "final")]).toEqual([
      6, 6, 2, 9,
    ]);
  });

  test("it declares the other cameras of d310ea6, only DoUOrTJbIu4 attributed to a target camera", () => {
    expect(PROTOCOL.otherCameras.map(windowId)).toEqual([
      "ZxCeWQ3Lcig 2026-12-03T20:39:55.000Z C@95+roll2",
      "ZxCeWQ3Lcig 2026-12-03T22:48:00.000Z C@95",
      "ZxCeWQ3Lcig 2026-12-03T23:37:00.000Z A@232",
      "exkU6Rjn0vM 2026-12-03T22:48:00.000Z C@95",
      "YALaT1P39xs 2026-12-04T16:43:00.000Z C@95+probe",
      "B_waF26In9o 2026-12-04T16:43:00.000Z C@95+probe",
      ...["1EiC9bvVGnk", "AQMaw6OAeHY", "CXYr04BWvmc", "GYEdeLtxz6c", "YALaT1P39xs", "dMufmNEwXRc", "eSWxGOZLgCU"].map(
        (v) => `${v}.ts`,
      ),
      "sTF-6_xinUU.ts",
      "DoUOrTJbIu4.ts",
    ]);
    expect(PROTOCOL.otherCameras.filter((o) => o.sameCameraAs).map((o) => [o.video, o.sameCameraAs])).toEqual([
      ["DoUOrTJbIu4", JACKSON],
    ]);
  });
});

describe("each check's policy (F5)", () => {
  const dirs = ["right", "left", "down", "up"];
  const { identity, aim } = checkPolicies(PROTOCOL.policies);

  test("identity requires other cameras, the mirror and the synthetics; it reports shifts, zooms and rolls", () => {
    expect(identity.kind).toBe("sobel_orientation_v1");
    expect(identity.required).toEqual([OTHER_CAMERAS, OBSTRUCTED, "mirror", ...SYNTHETICS.map((s) => s.name)]);
    expect(identity.reported).toEqual([
      ...[16, 32, 48, 64].flatMap((d) => dirs.map((dir) => `shift ${d} px ${dir}`)),
      "zoom 1.1x",
      "zoom 1.25x",
      "roll +2 deg",
      "roll -2 deg",
      "roll +5 deg",
      "roll -5 deg",
    ]);
  });

  test("aim requires other cameras, 64 px shifts, zoom 1.25x, rolls of 5 degrees, mid-window re-aims and M2", () => {
    expect(aim.kind).toBe("edge_alignment_v1");
    expect(aim.required).toEqual([
      OTHER_CAMERAS,
      OBSTRUCTED,
      ...dirs.map((dir) => `shift 64 px ${dir}`),
      "zoom 1.25x",
      "roll +5 deg",
      "roll -5 deg",
      ...[64, 160].flatMap((d) => dirs.map((dir) => `re-aim mid-window ${d} px ${dir}`)),
      ...dirs.map((dir) => `overlay-mask shift 64 px ${dir}`),
    ]);
    expect(aim.reported).toEqual([
      ...[16, 32, 48].flatMap((d) => dirs.map((dir) => `shift ${d} px ${dir}`)),
      "zoom 1.1x",
      "roll +2 deg",
      "roll -2 deg",
    ]);
  });

  test("a name that is not a declared negative, or one listed twice, is refused", () => {
    const known = new Set([
      OTHER_CAMERAS,
      OBSTRUCTED,
      ...TRANSFORMS.map((t) => t.name),
      ...SYNTHETICS.map((s) => s.name),
    ]);
    for (const p of [identity, aim]) for (const n of [...p.required, ...p.reported]) expect(known.has(n)).toBe(true);
    const sets = copy().policies;
    expect(() =>
      checkPolicies({ ...sets, aim: { ...sets.aim, required: ["overlay-preserving shift 64 px up"] } }),
    ).toThrow(/aim: overlay-preserving shift 64 px up is not a declared negative/);
    expect(() => checkPolicies({ ...sets, identity: { ...sets.identity, reported: ["mirror"] } })).toThrow(
      /identity: mirror is listed twice/,
    );
  });
});

describe("the protocol file's own refusals", () => {
  const refused = (change: (p: Protocol) => void, why: RegExp) => {
    const p = copy();
    change(p);
    expect(() => parseProtocol(encode(p))).toThrow(ProtocolRefusal);
    expect(() => parseProtocol(encode(p))).toThrow(why);
  };

  test("the committed file parses, and a copy of it re-encoded is accepted", () => {
    expect(() => parseProtocol(encode(copy()))).not.toThrow();
  });

  test("an overlay outside the grid, an unknown field, a window declared twice", () => {
    refused((p) => (p.targets[0]!.overlays[0]!.w = 161), /not a rectangle of the 160x90 grid/);
    refused((p) => Object.assign(p.targets[0]!, { positivesExtra: [] }), /not a protocol/);
    refused((p) => p.otherCameras.push(p.otherCameras[0]!), /the window ZxCeWQ3Lcig .* is declared twice/);
  });

  test("a read that is not a spec's rung and decode, a spec in its place, a loose file without its sha256", () => {
    refused((p) => (p.read.rung.codec = "avc1.4D401F"), /not a protocol/);
    refused((p) => Object.assign(p.read.decode, { scaler: "bilinear" }), /not a protocol/);
    refused(
      (p) => Object.assign(p, { spec: "d69b31465d76d6add3681e08de573545d72a1c725cc40a0b278ab421e733f8aa" }),
      /not a protocol/,
    );
    const loose = (p: Protocol) => p.otherCameras.find((o) => "loose" in o)! as { sha256?: string };
    refused((p) => delete loose(p).sha256, /not a protocol/);
    refused((p) => (loose(p).sha256 = "0".repeat(63)), /not a protocol/);
  });

  test("an other camera that is a target camera, or claims a camera that is not a target", () => {
    refused((p) => (p.otherCameras[0]!.video = TOKYO), /is a capture of a target camera/);
    refused((p) => (p.otherCameras[0]!.sameCameraAs = "ZxCeWQ3Lcig"), /claims to be ZxCeWQ3Lcig/);
  });

  test("an obstructed window that a check does not require, an empty service, an unknown operating group", () => {
    refused(
      (p) => (p.policies.aim.required = p.policies.aim.required.filter((n) => n !== OBSTRUCTED)),
      /aim: an obstructed window is a required negative, and obstructed windows is not/,
    );
    refused((p) => {
      p.policies.identity.required = p.policies.identity.required.filter((n) => n !== OBSTRUCTED);
      p.policies.identity.reported.push(OBSTRUCTED);
    }, /identity: an obstructed window is a required negative/);
    refused((p) => (p.service.through = "2026-12-02"), /the service runs from 2026-12-03 through 2026-12-02/);
    refused((p) => Object.assign(p.targets[0]!, { operating: "dusk" }), /not a protocol/);
    refused(
      (p) => (p.targets[1]!.positives.find((x) => x.obstructed)!.obstructed!.evidence.file = "../x.jpg"),
      /not a protocol/,
    );
  });
});

describe("operating hours, computed from the sun", async () => {
  const templates = SpecTemplates.parse(await Bun.file(join(dirname(PROTOCOL_FILE), "spec-templates.json")).json());
  const WINDOW = { prerollS: 5, lengthS: 60, postrollS: 5 };
  const equator = (operating: "day" | "twilight" | "night", lon = 0) => ({
    name: "Null Island",
    location: { lat: 0, lon },
    operating,
  });
  const equinox = { from: "2026-03-20", through: "2026-03-20" };

  test("a known sun: on the equator at the equinox, day 07-17 and night 19-04 UTC; no hour all twilight", () => {
    // Sunrise about 06:07 and sunset about 18:07 UTC (solar noon 12:07, the equation of time −7.5 min); civil twilight
    // lasts about 24 minutes, so no whole hour is twilight.
    expect(operatingHours(equator("day"), equinox, WINDOW)).toEqual({
      group: "day",
      service: equinox,
      window: WINDOW,
      hours: [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
      mask: "0x3ff80",
      nearBoundary: [],
    });
    expect(operatingHours(equator("night"), equinox, WINDOW).hours).toEqual([0, 1, 2, 3, 4, 19, 20, 21, 22, 23]);
    expect(() => operatingHours(equator("twilight"), equinox, WINDOW)).toThrow(ProtocolRefusal);
    expect(() => operatingHours(equator("twilight"), equinox, WINDOW)).toThrow(/no UTC hour is twilight throughout/);
  });

  test("an hour operates only if every window starting in it has all its footage in the group, both ends", () => {
    const at = (lon: number, t: string) => sunElevation(0, lon, Date.parse(`2026-03-20T${t}Z`));
    // At 1.7719° E the sun sets at 18:01:00 UTC: a window starting at 17:59:59 reads footage to 18:01:04, after it.
    expect([at(1.7719, "18:00:55"), at(1.7719, "18:01:05")].map(Math.sign)).toEqual([1, -1]);
    const dusk = operatingHours(equator("day", 1.7719), equinox, WINDOW).hours;
    expect([dusk.includes(16), dusk.includes(17)]).toEqual([true, false]);
    // At 2.0704° E it rises at 05:59:57.5: a window starting at 06:00:00 reads footage from 05:59:55, before it.
    expect([at(2.0704, "05:59:55"), at(2.0704, "06:00:00")].map(Math.sign)).toEqual([-1, 1]);
    const dawn = operatingHours(equator("day", 2.0704), equinox, WINDOW).hours;
    expect([dawn.includes(6), dawn.includes(7)]).toEqual([false, true]);
    // Without the window's reach (none before h:00, none after (h + 1):00) both hours would operate.
    const bare = { prerollS: 0, lengthS: 0, postrollS: 0 };
    expect(operatingHours(equator("day", 1.7719), equinox, bare).hours).toContain(17);
    expect(operatingHours(equator("day", 2.0704), equinox, bare).hours).toContain(6);
  });

  test("an hour operates only if it does on every day of the service", () => {
    // Tokyo's 08:00 UTC is -6.46° on its worst day of 3-15 Dec: night, near the boundary. A service on the June
    // solstice has no night hour at 08:00.
    const tokyo = PROTOCOL.targets[0]!;
    expect(operatingHours(tokyo, { from: "2026-06-21", through: "2026-06-21" }, WINDOW).hours).not.toContain(8);
    expect(operatingHours(tokyo, PROTOCOL.service, WINDOW).nearBoundary.map((n) => n.hour)).toEqual([8]);
  });

  test("the committed cameras, their window from their templates: Tokyo night UTC 8-20, Jackson day UTC 15-22", () => {
    const operating = operatingOf(PROTOCOL, templates);
    const [tokyo, jackson] = [operating.get(TOKYO)!, operating.get(JACKSON)!];
    expect(PROTOCOL.service).toEqual({ from: "2026-12-03", through: "2026-12-15" });
    expect([tokyo.group, tokyo.window, tokyo.hours, tokyo.mask]).toEqual([
      "night",
      WINDOW,
      [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
      "0x1fff00",
    ]);
    expect([jackson.group, jackson.window, jackson.hours, jackson.mask]).toEqual([
      "day",
      WINDOW,
      [15, 16, 17, 18, 19, 20, 21, 22],
      "0x7f8000",
    ]);
    // The mask: bit h for hour h (apps/admin's parseHours reads these strings: apps/admin/test).
    for (const o of [tokyo, jackson]) expect(Number(o.mask)).toBe(o.hours.reduce((m, h) => m | (1 << h), 0));
  });

  test("refused: an operating group with no hour, a target with no template, templates whose windows differ", () => {
    const twilight = copy();
    twilight.targets[0]!.operating = "twilight";
    expect(() => operatingOf(twilight, templates)).toThrow(/Tokyo .*: no UTC hour is twilight throughout/);
    expect(() =>
      operatingOf(
        PROTOCOL,
        templates.filter((t) => t.camera !== JACKSON),
      ),
    ).toThrow(/Jackson Town Square: no spec template is of camera 3MUS7A8OTXo/);
    const longer = templates.map((t) =>
      t.name === "tokyo-yasukuni-640x640"
        ? { ...t, spec: { ...t.spec, window: { ...t.spec.window, postrollS: 6 } } }
        : t,
    );
    expect(() => operatingOf(PROTOCOL, longer)).toThrow(ProtocolRefusal);
    expect(() => operatingOf(PROTOCOL, longer)).toThrow(/Tokyo .*: its spec templates' windows differ/);
  });

  test("a window lies within the hours iff every instant of it does", () => {
    const at = (iso: string, s: number) => ({ startMs: Date.parse(iso), endMs: Date.parse(iso) + s * 1000 });
    const night = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
    expect(withinHours(at("2026-12-03T20:29:55Z", 70), night)).toBe(true);
    expect(withinHours(at("2026-12-04T20:59:00Z", 60), night)).toBe(true); // ends at 21:00:00, exclusive
    expect(withinHours(at("2026-12-04T20:59:00Z", 61), night)).toBe(false);
    expect(withinHours(at("2026-12-04T07:59:55Z", 70), night)).toBe(false);
    expect(withinHours(at("2026-12-04T23:59:50Z", 20), [23, 0])).toBe(true); // across midnight
    expect(withinHours(at("2026-12-04T23:59:50Z", 20), [23])).toBe(false);
  });
});

describe("the held-out windows' group: a feed operates only in the group its count accuracy is measured in", async () => {
  const templates = SpecTemplates.parse(await Bun.file(join(dirname(PROTOCOL_FILE), "spec-templates.json")).json());
  // The declaration's times only: no held-out capture is named, listed or read.
  const declared = HeldOutDeclaration.parse(await Bun.file(HELD_OUT_FILE).json()).windows;
  const OPERATING = operatingOf(PROTOCOL, templates);

  test("the committed declaration: Tokyo's seven windows at night, Jackson's two by day", () => {
    const groups = checkHeldOutGroups(PROTOCOL, templates, OPERATING, declared);
    expect(groups.get(TOKYO)!.map((g) => [g.start, g.appearance])).toEqual(
      [
        "2026-12-04T11:00:00Z",
        "2026-12-04T12:00:00Z",
        "2026-12-04T14:00:00Z",
        "2026-12-04T15:00:00Z",
        "2026-12-07T09:00:00Z",
        "2026-12-07T10:00:00Z",
        "2026-12-07T11:00:00Z",
      ].map((s) => [s, "night"]),
    );
    expect(groups.get(JACKSON)!.map((g) => [g.start, g.midpoint, g.appearance])).toEqual([
      ["2026-12-04T19:00:00Z", "2026-12-04T19:00:30.000Z", "day"],
      ["2026-12-04T20:00:00Z", "2026-12-04T20:00:30.000Z", "day"],
    ]);
  });

  test("refused: a held-out window in another group, of no template, of no target camera; a target without one", () => {
    const refused = (p: Protocol, ws: { feed: string; start: string }[], why: RegExp) => {
      expect(() => checkHeldOutGroups(p, templates, operatingOf(p, templates), ws)).toThrow(ProtocolRefusal);
      expect(() => checkHeldOutGroups(p, templates, operatingOf(p, templates), ws)).toThrow(why);
    };
    // Jackson at 03:00 local (10:00 UTC): night, but Jackson operates by day.
    refused(
      PROTOCOL,
      [...declared, { feed: "jackson-town-square", start: "2026-12-04T10:00:00Z" }],
      /held-out jackson-town-square 2026-12-04T10:00:00Z is night \(sun -\d+\.\d\d° at 2026-12-04T10:00:30.000Z\), but Jackson Town Square operates day/,
    );
    const nightJackson = copy();
    nightJackson.targets[1]!.operating = "night";
    refused(nightJackson, declared, /held-out jackson-town-square 2026-12-04T19:00:00Z is day/);
    refused(
      PROTOCOL,
      [...declared, { feed: "boston", start: "2026-12-04T19:00:00Z" }],
      /no spec template is feed boston/,
    );
    // Tokyo on 15 Dec at 07:59 UTC (16:59 JST): night at its midpoint (-6.37°), but its window starts in hour 7, not
    // an operating hour (the sun is above -6° in it on some days of the service).
    refused(
      PROTOCOL,
      [...declared, { feed: "tokyo-yasukuni", start: "2026-12-15T07:59:00Z" }],
      /held-out tokyo-yasukuni 2026-12-15T07:59:00Z is not within Tokyo .* operating hours \(UTC 8 9 10/,
    );
    const tokyoOnly = copy();
    tokyoOnly.targets.pop();
    refused(tokyoOnly, declared, /its camera 3MUS7A8OTXo is not a target camera/);
    refused(
      PROTOCOL,
      declared.filter((w) => w.feed === "tokyo-yasukuni"),
      /Jackson Town Square has no held-out window/,
    );
  });
});

describe("the obstructed window and its evidence", () => {
  test("exactly one, Jackson 2026-12-05 18:30Z, its frame committed and pinned by sha256", async () => {
    const obstructed = PROTOCOL.targets.flatMap((t) =>
      t.positives
        .filter((p) => p.obstructed)
        .map((p) => [windowId({ video: t.video, ...p }), p.obstructed!.evidence.file]),
    );
    expect(obstructed).toEqual([
      [`${JACKSON} 2026-12-05T18:30:00.000Z C@95+calib`, "evidence/3MUS7A8OTXo-2026-12-05T1830Z-calib.jpg"],
    ]);
    await checkEvidence(PROTOCOL, (file) => Bun.file(join(dirname(PROTOCOL_FILE), file)).bytes());
  });

  test("evidence of another sha256 is refused", async () => {
    const p = copy();
    p.targets[1]!.positives.find((x) => x.obstructed)!.obstructed!.evidence.sha256 = "0".repeat(64);
    const check = checkEvidence(p, (file) => Bun.file(join(dirname(PROTOCOL_FILE), file)).bytes());
    await expect(check).rejects.toThrow(ProtocolRefusal);
    await expect(checkEvidence(p, (file) => Bun.file(join(dirname(PROTOCOL_FILE), file)).bytes())).rejects.toThrow(
      /18:30:00.000Z C@95\+calib: its evidence evidence\/3MUS7A8OTXo-2026-12-05T1830Z-calib.jpg has sha256 a526/,
    );
  });
});

describe("the binding: the file, its recorded sha256, the manifest", () => {
  const [a, b] = ["a".repeat(64), "b".repeat(64)];
  const line = (h: string) => `Recorded: \`packages/engine/calibration/view-protocol.json\` sha256 \`${h}\`.`;

  test("every record line, in order; none is refused", () => {
    expect(recordedProtocolHashes(`x\n${line(b)}\ny\n${line(a)}\nz ${line(b)}\n${line(b)}\n`)).toEqual([b, a, b]);
    expect(() => recordedProtocolHashes(`  ${line(a)}`)).toThrow(/records no sha256/);
    expect(() => recordedProtocolHashes("")).toThrow(ProtocolRefusal);
  });

  test("all three must agree; the last record line binds", () => {
    expect(() => bindProtocol(a, [a], a)).not.toThrow();
    expect(() => bindProtocol(a, [b, a], a)).not.toThrow();
    expect(() => bindProtocol(a, [a, b], a)).toThrow(/is not the one TRACKER-DECISIONS.md records, b+:/);
    expect(() => bindProtocol(a, [a], b)).toThrow(/the manifest names protocol b+, not the declared protocol a+/);
  });

  test("a manifest names no spec: how windows are read is the protocol's", () => {
    expect(() => Manifest.parse({ ...manifestIn("/m"), spec: "specs/x.json" })).toThrow();
    expect(PROTOCOL.read).toEqual({
      rung: { width: 1280, height: 720, fps: 30, codec: "avc1.4d401f" },
      decode: {
        ffmpeg: "9.0",
        convert: {
          rounding: "accurate",
          chroma: "bilinear",
          fullChromaInterpolation: false,
          matrix: "bt709",
          range: "tv",
        },
        resize: { scaler: "bilinear" },
        sampleEvery: 3,
      },
    });
  });
});

describe("the manifest's plan", () => {
  const dir = "/x/spikes";

  test("every declared negative and `always` positive, in declared order; a provisional run skips a missing `final`", () => {
    const plan = planOf(PROTOCOL, manifestIn(dir));
    expect(plan.targets.map((t) => t.positives.length)).toEqual([6, 2]);
    expect(plan.others.map((o) => o.input)).toEqual(PROTOCOL.otherCameras.map((o) => pathIn(dir, o)));
    // A `final` positive that exists is used by a provisional run.
    const m = manifestIn(dir);
    const calib = PROTOCOL.targets[1]!.positives.find((p) => p.required === "final")!;
    m.windows[windowId({ video: JACKSON, ...calib })] = "/x/calib";
    expect(
      planOf(PROTOCOL, m)
        .targets[1]!.positives.map((p) => p.input)
        .at(-1),
    ).toBe("/x/calib");
    expect(planOf(PROTOCOL, manifestIn(dir, "final")).targets.map((t) => t.positives.length)).toEqual([12, 11]);
  });

  test("every declared negative must be mapped", () => {
    for (const o of PROTOCOL.otherCameras) {
      const m = manifestIn(dir);
      delete m.windows[windowId(o)];
      expect(() => planOf(PROTOCOL, m)).toThrow(`the declared negative ${windowId(o)} is not in the manifest`);
    }
  });

  test("an `always` positive always, and in a final run every positive", () => {
    const always = manifestIn(dir);
    delete always.windows[`${JACKSON} 2026-12-04T17:29:55.000Z C@95+dev`];
    expect(() => planOf(PROTOCOL, always)).toThrow(ManifestRefusal);
    for (const t of PROTOCOL.targets)
      for (const p of t.positives) {
        const m = manifestIn(dir, "final");
        delete m.windows[windowId({ video: t.video, ...p })];
        expect(() => planOf(PROTOCOL, m)).toThrow(/the declared positive .* is not in the final manifest/);
      }
  });

  test("an undeclared window is refused: a held-out one, another capture of a declared window, an extra camera", () => {
    for (const id of [
      `${TOKYO} 2026-12-04T10:59:55.000Z C@95+heldout`,
      `${TOKYO} 2026-12-03T20:29:55.000Z C@95+roll`,
      "NEWNEWNEWNE.ts",
    ]) {
      const m = manifestIn(dir);
      m.windows[id] = "/x/y";
      expect(() => planOf(PROTOCOL, m)).toThrow(`the protocol declares no window ${id}`);
    }
  });
});

describe("a window checked against its declaration", () => {
  const T = "2026-12-04T13:29:55.000Z";
  const w = (over: Partial<CalibrationWindow>): CalibrationWindow => ({
    label: "",
    path: `/x/${TOKYO}/${T}/C@95+night`,
    real: "",
    video: TOKYO,
    span: { startMs: Date.parse(T), endMs: Date.parse(T) + 70_000 },
    sha256: null,
    sqs: [],
    sampled: [],
    partial: null,
    pictures: [],
    ...over,
  });
  const declared = { video: TOKYO, start: T, capture: "C@95+night" };

  test("its report.json's video, its window's start and its label are the declared ones", () => {
    expect(() => checkWindow(declared, w({}))).not.toThrow();
    expect(() => checkWindow(declared, w({ video: "ZxCeWQ3Lcig" }))).toThrow(
      /a capture of ZxCeWQ3Lcig, not ErHJBXTmm2Q/,
    );
    expect(() => checkWindow(declared, w({ span: { startMs: Date.parse(T) + 5000, endMs: 0 } }))).toThrow(
      /whose window starts 2026-12-04T13:30:00.000Z/,
    );
    expect(() => checkWindow(declared, w({ path: "/x/C@95+roll" }))).toThrow(/not a C@95\+night capture/);
    expect(() => checkWindow(declared, w({ span: null }))).toThrow(/not a capture window/);
  });

  test("a loose file's name is its video, it has no span, and its bytes are the declared sha256", () => {
    const [h, other] = ["d".repeat(64), "e".repeat(64)];
    const loose = { video: "dMufmNEwXRc", sha256: h };
    expect(() => checkWindow(loose, w({ video: "dMufmNEwXRc", span: null, sha256: h }))).not.toThrow();
    expect(() => checkWindow(loose, w({ video: "eSWxGOZLgCU", span: null, sha256: h }))).toThrow(
      /a capture of eSWxGOZLgCU/,
    );
    expect(() => checkWindow(loose, w({ video: "dMufmNEwXRc", sha256: h }))).toThrow(/not a loose segment file/);
    expect(() => checkWindow(loose, w({ video: "dMufmNEwXRc", span: null, sha256: other }))).toThrow(
      new RegExp(`of sha256 ${other}, not ${h}`),
    );
  });
});

/** Runs the tool on a manifest; its exit code and stderr. */
async function runTool(manifest: unknown, dir: string, ...args: string[]) {
  const path = join(dir, "manifest.json");
  await Bun.write(path, JSON.stringify(manifest));
  const proc = Bun.spawn(["bun", TOOL, "--manifest", path, "--out", join(dir, "r"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  return { code, stderr, wrote: await Bun.file(join(dir, "r.json")).exists() };
}

describe("the tool refuses before it scores anything", () => {
  const scratch = () => mkdtemp(join(tmpdir(), "parallax-calib-"));
  const firstTokyo = windowId({ video: TOKYO, ...PROTOCOL.targets[0]!.positives[0]! });

  test("a manifest of another protocol", async () => {
    const dir = await scratch();
    const { code, stderr, wrote } = await runTool({ ...manifestIn(dir), protocol: "c".repeat(64) }, dir);
    expect(code).not.toBe(0);
    expect(stderr).toContain("ProtocolRefusal");
    expect(stderr).toContain(`the manifest names protocol ${"c".repeat(64)}`);
    expect(wrote).toBe(false);
  });

  test("a manifest naming a held-out capture, by name, before reading anything", async () => {
    const dir = await scratch();
    const manifest = manifestIn(dir);
    // The paths do not exist: a refusal can only come from the name, never from the contents.
    manifest.windows[firstTokyo] = join(dir, "b/C@95+heldout");
    const { code, stderr, wrote } = await runTool(manifest, dir);
    expect(code).not.toBe(0);
    expect(stderr).toContain("HeldOutRefusal");
    expect(stderr).toContain("b/C@95+heldout is a held-out capture");
    expect(wrote).toBe(false);
  });

  test("a symlink to a held-out capture, by its resolved path, before reading it (F1)", async () => {
    const dir = await scratch();
    await mkdir(join(dir, "sealed/C@95+heldout"), { recursive: true });
    const path = pathIn(dir, { video: TOKYO, ...PROTOCOL.targets[0]!.positives[0]! });
    await mkdir(join(path, ".."), { recursive: true });
    await symlink(join(dir, "sealed/C@95+heldout"), path);
    // Nothing inside the target: a refusal can only come from the resolved path.
    const { code, stderr, wrote } = await runTool(manifestIn(dir), dir);
    expect(code).not.toBe(0);
    expect(stderr).toContain("HeldOutRefusal");
    expect(stderr).toContain("sealed/C@95+heldout is a held-out capture");
    expect(wrote).toBe(false);
  });

  test("a hard link to a held-out capture's file, before reading it", async () => {
    const dir = await scratch();
    await mkdir(join(dir, "sealed/C@95+heldout"), { recursive: true });
    await Bun.write(join(dir, "sealed/C@95+heldout/1.ts"), "sealed");
    const manifest = manifestIn(dir);
    manifest.windows[firstTokyo] = join(dir, "innocent.ts");
    await link(join(dir, "sealed/C@95+heldout/1.ts"), join(dir, "innocent.ts"));
    const { code, stderr, wrote } = await runTool(manifest, dir);
    expect(code).not.toBe(0);
    expect(stderr).toContain("HeldOutRefusal");
    expect(stderr).toContain("innocent.ts has 2 hard links");
    expect(wrote).toBe(false);
  });

  test("--write-blobs unless the manifest is final (F3)", async () => {
    const dir = await scratch();
    const { code, stderr, wrote } = await runTool(manifestIn(dir), dir, "--write-blobs", join(dir, "blobs"));
    expect(code).toBe(64);
    expect(stderr).toContain("--write-blobs needs a final manifest; this one is provisional");
    expect(wrote).toBe(false);
  });

  test("a manifest without a declared negative (F2)", async () => {
    const dir = await scratch();
    const manifest = manifestIn(dir);
    delete manifest.windows["exkU6Rjn0vM 2026-12-03T22:48:00.000Z C@95"];
    const { code, stderr, wrote } = await runTool(manifest, dir);
    expect(code).not.toBe(0);
    expect(stderr).toContain("ManifestRefusal");
    expect(stderr).toContain("the declared negative exkU6Rjn0vM 2026-12-03T22:48:00.000Z C@95 is not in the manifest");
    expect(wrote).toBe(false);
  });
});
