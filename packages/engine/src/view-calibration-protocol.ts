// The view calibration protocol as committed data (TRACKER-DECISIONS.md, "view calibration protocol", amended "identity
// and aim, after the split", "the protocol as committed data", "reads by rung and decode, not by spec" and "amended
// after the provisional run of 6 Dec"): calibration/view-protocol.json declares how every window is read (a rung and a
// decode), the service period, the target cameras (video id, name, location, overlay rectangles, operating group,
// every positive window, an obstructed one with its evidence), the other-camera negatives with their camera
// attribution (a loose file also by its sha256, amendment "loose files pinned by content"), and each check's required
// and reported negatives. A camera's operating hours are computed from its location, its operating group and the
// service period and its spec templates' window (operatingOf), never typed. The file's sha256 is recorded in the amendment, and a run's manifest
// names it too: the tool refuses unless all three agree. The manifest only says where each declared window is on this
// machine, and whether the run is provisional or final. Pure but for the two fixed paths: reading them is the tool's.

import { SpecDecode, SpecRung } from "@parallax/core";
import { basename, join } from "node:path";
import { z } from "zod";
import { MIN_MASK_CELLS } from "./sobel-orientation";
import type { CalibrationWindow } from "./view-calibration-input";
import { fileRecord, type FileRecord } from "./view-calibration-report";
import {
  AIM_TOLERANCE,
  APPEARANCES,
  appearanceOf,
  midpoint,
  MIN_MARGIN,
  nearBoundary,
  OverlayJson,
  overlayCells,
  sunElevation,
  SYNTHETICS,
  TRANSFORMS,
  type Appearance,
} from "./view-calibration";

/** The protocol file and the decisions log that records its sha256: fixed, never taken from a manifest. */
export const PROTOCOL_FILE = join(import.meta.dir, "../calibration/view-protocol.json");
export const DECISIONS_FILE = join(import.meta.dir, "../TRACKER-DECISIONS.md");

/** A protocol file, or a binding of it, that the declared protocol does not allow. */
export class ProtocolRefusal extends Error {
  override name = "ProtocolRefusal";
}

/** A manifest the declared protocol does not allow. */
export class ManifestRefusal extends Error {
  override name = "ManifestRefusal";
}

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);

// ---------------------------------------------------------------------------------------------------------------
// Each check's policy (F5): its declared sets come from the protocol file, its kind and rule from the code

/** The negatives of the other cameras: every declared one, and each other target camera's positives. */
export const OTHER_CAMERAS = "other cameras";
/** The negatives of a camera's own obstructed windows (declared positives whose roadway is not visible). */
export const OBSTRUCTED = "obstructed windows";

export type CheckPolicy = {
  check: "identity" | "aim";
  kind: "sobel_orientation_v1" | "edge_alignment_v1";
  /** Negatives by name: OTHER_CAMERAS, OBSTRUCTED, a TRANSFORMS name or a SYNTHETICS name. */
  required: readonly string[];
  reported: readonly string[];
  rule: string;
};

const PolicySets = z.strictObject({ required: z.array(z.string()).min(1), reported: z.array(z.string()) });
type PolicySets = z.infer<typeof PolicySets>;

const RULES = {
  identity: {
    kind: "sobel_orientation_v1",
    rule:
      "P = the least leave-one-window-out score over the positives in the operating hours, N = the greatest " +
      "required-negative window score; " +
      `pass iff P - N >= ${MIN_MARGIN} and the final mask (overlay cells removed) has >= ${MIN_MASK_CELLS} cells; ` +
      "threshold = floor((P + N) / 2).",
  },
  aim: {
    kind: "edge_alignment_v1",
    rule:
      `tolerance maxShift ${AIM_TOLERANCE.maxShift}, maxScale ${AIM_TOLERANCE.maxScale}, maxRoll ` +
      `${AIM_TOLERANCE.maxRoll}; pass iff the final reference passes checkAim, every required negative is unmeasured ` +
      "or outside the tolerance against every map alone and under the kind's map selection, and every positive window " +
      "in the operating hours (leave one out: its group's map rebuilt without it) is measured within the tolerance.",
  },
} as const;

/**
 * Each check's policy from the protocol's declared sets: refused (ProtocolRefusal) unless every name is a declared
 * negative (OTHER_CAMERAS, OBSTRUCTED, a TRANSFORMS name or a SYNTHETICS name) and none is listed twice.
 */
export function checkPolicies(sets: { identity: PolicySets; aim: PolicySets }): {
  identity: CheckPolicy;
  aim: CheckPolicy;
} {
  const known = new Set([
    OTHER_CAMERAS,
    OBSTRUCTED,
    ...TRANSFORMS.map((t) => t.name),
    ...SYNTHETICS.map((s) => s.name),
  ]);
  const policy = (check: "identity" | "aim"): CheckPolicy => {
    const { required, reported } = sets[check];
    const all = [...required, ...reported];
    for (const n of all) if (!known.has(n)) throw new ProtocolRefusal(`${check}: ${n} is not a declared negative`);
    const twice = all.find((n, i) => all.indexOf(n) !== i);
    if (twice !== undefined) throw new ProtocolRefusal(`${check}: ${twice} is listed twice`);
    return { check, kind: RULES[check].kind, required, reported, rule: RULES[check].rule };
  };
  return { identity: policy("identity"), aim: policy("aim") };
}

// ---------------------------------------------------------------------------------------------------------------
// The protocol file

const Start = z.iso.datetime({ precision: 3 });
const CaptureLabel = z.string().regex(/^[A-Z]@\d+(\+[a-z0-9]+)?$/);
const Video = z.string().regex(/^[A-Za-z0-9_-]{11}$/);

/**
 * A window whose roadway at the feed's counting line is not visible in its sampled pictures, so a hand counter could
 * not count it: judged by a person on a frame, before the final run. The frame is committed beside the protocol file
 * (`evidence/…`) and pinned by its sha256.
 */
const Obstructed = z.strictObject({
  criterion: z.string().min(1),
  observed: z.string().min(1),
  judged: z.string().min(1),
  evidence: z.strictObject({ file: z.string().regex(/^evidence\/[A-Za-z0-9._+-]+$/), sha256: Hex64 }),
});

const Positive = z.strictObject({
  start: Start,
  capture: CaptureLabel,
  /** "always": every run needs it; "final": the final run needs it (a provisional run uses it if the manifest maps it). */
  required: z.enum(["always", "final"]),
  /** Declared obstructed: no positive at all, but a required negative of its own camera (OBSTRUCTED). */
  obstructed: Obstructed.optional(),
});

const Target = z.strictObject({
  name: z.string().min(1),
  video: Video,
  zone: z.string().min(1),
  utcOffsetMinutes: z.int(),
  location: z.strictObject({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }),
  overlays: z.array(OverlayJson),
  /** The appearance group the feed operates in: the group of its declared held-out windows (checkHeldOutGroups). */
  operating: z.enum(APPEARANCES),
  positives: z.array(Positive).min(2),
});

const OtherCamera = z.union([
  z.strictObject({
    video: Video,
    start: Start,
    capture: CaptureLabel,
    note: z.string(),
    /** The target camera this capture shows under another video id: reported for it, required for the others. */
    sameCameraAs: Video.optional(),
  }),
  z.strictObject({
    video: Video,
    loose: z.literal(true),
    /** The loose file's sha256: nothing in its bytes says which camera it is, so its content is pinned here. */
    sha256: Hex64,
    note: z.string(),
    sameCameraAs: Video.optional(),
  }),
]);

export const Protocol = z.strictObject({
  about: z.string(),
  /** How every window is read: the rung and the decode (a spec's source.rung and decode). */
  read: z.strictObject({ rung: SpecRung, decode: SpecDecode }),
  /** The days the service runs, UTC, both included: an operating hour is in its group on every one of them. */
  service: z.strictObject({ from: z.iso.date(), through: z.iso.date() }),
  targets: z.array(Target).min(1),
  otherCameras: z.array(OtherCamera),
  policies: z.strictObject({ identity: PolicySets, aim: PolicySets }),
});
export type Protocol = z.infer<typeof Protocol>;
export type Target = z.infer<typeof Target>;
export type Positive = z.infer<typeof Positive>;
export type OtherCamera = z.infer<typeof OtherCamera>;
export type Service = Protocol["service"];

/** A declared window: a capture (its start and label) or a loose segment file (its sha256). */
type Declared = { video: string; start?: string; capture?: string; sha256?: string };

/** A declared window's id, the manifest's key for it: `<video> <start> <capture>`, or `<video>.ts` for a loose file. */
export const windowId = (d: Declared) =>
  d.start === undefined ? `${d.video}.ts` : `${d.video} ${d.start} ${d.capture}`;

/**
 * The protocol file's bytes parsed and checked: every overlay a rectangle of the grid, every window id once, target
 * videos distinct, no other camera a capture of a target camera, every `sameCameraAs` a target camera, both policies
 * valid (checkPolicies) and, if any window is declared obstructed, both requiring OBSTRUCTED, and the service period
 * not empty. Refused (ProtocolRefusal) otherwise. (Each target's operating hours need its templates: operatingOf.)
 */
export function parseProtocol(bytes: Uint8Array): { protocol: Protocol; record: FileRecord } {
  const record = fileRecord(bytes);
  const parsed = Protocol.safeParse(JSON.parse(record.text));
  if (!parsed.success) throw new ProtocolRefusal(`the protocol file is not a protocol: ${parsed.error.message}`);
  const protocol = parsed.data;
  const targets = protocol.targets.map((t) => t.video);
  if (new Set(targets).size !== targets.length) throw new ProtocolRefusal("a target camera is declared twice");
  for (const t of protocol.targets)
    try {
      overlayCells(t.overlays);
    } catch (e) {
      throw new ProtocolRefusal(`${t.name}: ${(e as Error).message}`);
    }
  const ids = [
    ...protocol.targets.flatMap((t) => t.positives.map((p) => windowId({ video: t.video, ...p }))),
    ...protocol.otherCameras.map(windowId),
  ];
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice !== undefined) throw new ProtocolRefusal(`the window ${twice} is declared twice`);
  for (const o of protocol.otherCameras) {
    if (targets.includes(o.video))
      throw new ProtocolRefusal(`${windowId(o)} is a capture of a target camera, not another camera`);
    if (o.sameCameraAs !== undefined && !targets.includes(o.sameCameraAs))
      throw new ProtocolRefusal(`${windowId(o)} claims to be ${o.sameCameraAs}, which is not a target camera`);
  }
  checkPolicies(protocol.policies);
  if (protocol.targets.some((t) => t.positives.some((p) => p.obstructed)))
    for (const check of ["identity", "aim"] as const)
      if (!protocol.policies[check].required.includes(OBSTRUCTED))
        throw new ProtocolRefusal(`${check}: an obstructed window is a required negative, and ${OBSTRUCTED} is not`);
  if (protocol.service.through < protocol.service.from)
    throw new ProtocolRefusal(`the service runs from ${protocol.service.from} through ${protocol.service.through}`);
  return { protocol, record };
}

// ---------------------------------------------------------------------------------------------------------------
// Operating hours, the held-out windows' group, the obstructed windows' evidence

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** A window's tracking range as a spec template declares it: its preroll, length and postroll, seconds. */
export type TrackingWindow = { prerollS: number; lengthS: number; postrollS: number };

/** The spec templates as the protocol needs them: each feed's name, its camera and its window. */
export type TemplatesWindows = readonly { name: string; camera: string; spec: { window: TrackingWindow } }[];

export type OperatingHours = {
  group: Appearance;
  service: Service;
  /** The window whose footage must lie in the group: its templates'. */
  window: TrackingWindow;
  /**
   * The UTC hours (0..23, ascending) h such that the sun is in `group` from h:00 − preroll through (h + 1):00 + length
   * + postroll (the footage of any window starting in hour h), on every day of the service.
   */
  hours: number[];
  /**
   * The hours as the admin manifest and the oracle take them (operators/admin/src/hours.ts): the on-chain 24-bit mask
   * of UTC hours in hex, bit h set when windows starting in hour h operate.
   */
  mask: string;
  /** Each operating hour whose sample nearest a group boundary is within 0.5° of it (reported; still operating). */
  nearBoundary: { hour: number; elevation: number }[];
};

/**
 * A target's operating hours: UTC hour h operates iff the sun at its location (sunElevation, the protocol's NOAA
 * series) is in its operating group throughout the footage of any window starting in hour h, from h:00 − preroll
 * through (h + 1):00 + length + postroll (sampled every minute from the first instant, and at the last), on every UTC
 * day of the service. Refused (ProtocolRefusal) if no hour operates. Times only: nothing is read.
 */
export function operatingHours(
  target: Pick<Target, "name" | "location" | "operating">,
  service: Service,
  window: TrackingWindow,
): OperatingHours {
  const from = Date.parse(`${service.from}T00:00:00Z`);
  const through = Date.parse(`${service.through}T00:00:00Z`);
  const { lat, lon } = target.location;
  const hours: number[] = [];
  const near: { hour: number; elevation: number }[] = [];
  for (let h = 0; h < 24; h++) {
    let operates = true;
    let nearest: number | null = null;
    const distance = (e: number) => Math.min(Math.abs(e), Math.abs(e + 6));
    for (let day = from; day <= through && operates; day += DAY_MS) {
      const first = day + h * HOUR_MS - window.prerollS * 1000;
      const last = day + (h + 1) * HOUR_MS + (window.lengthS + window.postrollS) * 1000;
      const samples = [];
      for (let t = first; t < last; t += 60_000) samples.push(t);
      samples.push(last);
      for (const t of samples) {
        const e = sunElevation(lat, lon, t);
        if (appearanceOf(e) !== target.operating) {
          operates = false;
          break;
        }
        if (nearest === null || distance(e) < distance(nearest)) nearest = e;
      }
    }
    if (!operates) continue;
    hours.push(h);
    if (nearBoundary(nearest!)) near.push({ hour: h, elevation: nearest! });
  }
  if (!hours.length)
    throw new ProtocolRefusal(
      `${target.name}: no UTC hour is ${target.operating} throughout on every day of the service`,
    );
  const mask = hours.reduce((m, h) => m | (1 << h), 0);
  return { group: target.operating, service, window, hours, mask: `0x${mask.toString(16)}`, nearBoundary: near };
}

/**
 * Each target camera's operating hours (operatingHours), by video, its window that of its spec templates. Refused
 * (ProtocolRefusal) if a target has no template, or its templates' windows differ.
 */
export function operatingOf(protocol: Protocol, templates: TemplatesWindows): Map<string, OperatingHours> {
  return new Map(
    protocol.targets.map((t) => {
      const windows = templates.filter((x) => x.camera === t.video).map((x) => x.spec.window);
      if (!windows.length) throw new ProtocolRefusal(`${t.name}: no spec template is of camera ${t.video}`);
      const [w] = windows;
      if (windows.some((x) => x.prerollS !== w!.prerollS || x.lengthS !== w!.lengthS || x.postrollS !== w!.postrollS))
        throw new ProtocolRefusal(`${t.name}: its spec templates' windows differ: ${JSON.stringify(windows)}`);
      const { prerollS, lengthS, postrollS } = w!;
      return [t.video, operatingHours(t, protocol.service, { prerollS, lengthS, postrollS })];
    }),
  );
}

/** Does `span` lie wholly within `hours` (every instant of [start, end) in an operating UTC hour)? */
export function withinHours(span: { startMs: number; endMs: number }, hours: readonly number[]): boolean {
  for (let k = Math.floor(span.startMs / HOUR_MS); k <= Math.floor((span.endMs - 1) / HOUR_MS); k++)
    if (!hours.includes(k % 24)) return false;
  return true;
}

/** A held-out window's appearance: the sun at its midpoint, as a positive's (times only). */
export type HeldOutGroup = { feed: string; start: string; midpoint: string; sun: number; appearance: Appearance };

/**
 * Every declared held-out window's appearance group, by target camera: the sun at the midpoint of its counted window
 * (its feed's template's window length from its start) at the camera's location. Refused (ProtocolRefusal) unless every
 * held-out window's feed is a template of a target camera, lies in that camera's operating group and its counted
 * window wholly within its operating hours (`operating`, operatingOf), and every target camera has a held-out window: a feed operates only in the group its count accuracy is measured in. From the
 * declaration's times only; no held-out capture is read.
 */
export function checkHeldOutGroups(
  protocol: Protocol,
  templates: TemplatesWindows,
  operating: ReadonlyMap<string, OperatingHours>,
  heldOut: readonly { feed: string; start: string }[],
): Map<string, HeldOutGroup[]> {
  const groups = new Map(protocol.targets.map((t) => [t.video, [] as HeldOutGroup[]]));
  for (const w of heldOut) {
    const template = templates.find((t) => t.name === w.feed);
    if (!template) throw new ProtocolRefusal(`held-out ${w.feed} ${w.start}: no spec template is feed ${w.feed}`);
    const target = protocol.targets.find((t) => t.video === template.camera);
    if (!target)
      throw new ProtocolRefusal(`held-out ${w.feed} ${w.start}: its camera ${template.camera} is not a target camera`);
    const startMs = Date.parse(w.start);
    if (Number.isNaN(startMs)) throw new ProtocolRefusal(`held-out ${w.feed}: ${w.start} is not an instant`);
    const span = { startMs, endMs: startMs + template.spec.window.lengthS * 1000 };
    const mid = midpoint(span);
    const sun = sunElevation(target.location.lat, target.location.lon, mid);
    const appearance = appearanceOf(sun);
    if (appearance !== target.operating)
      throw new ProtocolRefusal(
        `held-out ${w.feed} ${w.start} is ${appearance} (sun ${sun.toFixed(2)}° at ${new Date(mid).toISOString()}), ` +
          `but ${target.name} operates ${target.operating}: a feed operates only in the group its held-out windows measure`,
      );
    const hours = operating.get(target.video)!.hours;
    if (!withinHours(span, hours))
      throw new ProtocolRefusal(
        `held-out ${w.feed} ${w.start} is not within ${target.name}'s operating hours (UTC ${hours.join(" ")})`,
      );
    groups
      .get(target.video)!
      .push({ feed: w.feed, start: w.start, midpoint: new Date(mid).toISOString(), sun, appearance });
  }
  for (const t of protocol.targets)
    if (!groups.get(t.video)!.length)
      throw new ProtocolRefusal(
        `${t.name} has no held-out window: the group its count accuracy is measured in is unknown`,
      );
  return groups;
}

/**
 * Refuses (ProtocolRefusal) unless every obstructed window's evidence file (`read`, relative to the protocol file's
 * directory) has the declared sha256.
 */
export async function checkEvidence(protocol: Protocol, read: (file: string) => Promise<Uint8Array>): Promise<void> {
  for (const t of protocol.targets)
    for (const p of t.positives) {
      if (!p.obstructed) continue;
      const { file, sha256 } = p.obstructed.evidence;
      const actual = new Bun.CryptoHasher("sha256").update(await read(file)).digest("hex");
      if (actual !== sha256)
        throw new ProtocolRefusal(
          `${windowId({ video: t.video, ...p })}: its evidence ${file} has sha256 ${actual}, not the declared ${sha256}`,
        );
    }
}

// ---------------------------------------------------------------------------------------------------------------
// The binding: the protocol file, its recorded sha256, the manifest

/** The protocol file's recorded sha256s, in the decisions log's order: never none. */
export type Recorded = readonly [string, ...string[]];

/** How the decisions log records the protocol file's sha256 (one line per amendment of the file). */
const RECORD = /^Recorded: `packages\/engine\/calibration\/view-protocol\.json` sha256 `([0-9a-f]{64})`\.$/gm;

/**
 * Every sha256 of the protocol file the decisions log records, in order (a later amendment of the file records its new
 * hash below the earlier ones; bindProtocol binds the last). Refused (ProtocolRefusal) if there is none.
 */
export function recordedProtocolHashes(decisions: string): Recorded {
  const [first, ...rest] = [...decisions.matchAll(RECORD)].map((m) => m[1]!);
  if (first === undefined) throw new ProtocolRefusal("TRACKER-DECISIONS.md records no sha256 of the protocol file");
  return [first, ...rest];
}

/**
 * Refuses (ProtocolRefusal) unless the protocol file's sha256, the last one the decisions log records (of
 * recordedProtocolHashes) and the manifest's are one and the same.
 */
export function bindProtocol(file: string, recordedHashes: Recorded, manifest: string): void {
  const recorded = recordedHashes[recordedHashes.length - 1]!;
  if (file !== recorded)
    throw new ProtocolRefusal(
      `the protocol file's sha256 ${file} is not the one TRACKER-DECISIONS.md records, ${recorded}: ` +
        "a change to the protocol is an amendment recording its new hash",
    );
  if (manifest !== file)
    throw new ProtocolRefusal(`the manifest names protocol ${manifest}, not the declared protocol ${file}`);
}

// ---------------------------------------------------------------------------------------------------------------
// The manifest and the run's plan

export const Manifest = z.strictObject({
  /** The protocol file's sha256. */
  protocol: Hex64,
  status: z.enum(["provisional", "final"]),
  /** Where each declared window is: its id (windowId) to a capture directory or a loose `.ts` file. */
  windows: z.record(z.string(), z.string().min(1)),
});
export type Manifest = z.infer<typeof Manifest>;

/** What a run reads and scores, by declaration: each target's positives present, every other camera. */
export type Plan<T> = {
  targets: { target: Target; positives: { declared: Positive; input: T }[] }[];
  others: { declared: OtherCamera; input: T }[];
};

/**
 * The manifest's windows matched to the declarations: refused (ManifestRefusal) if it maps a window the protocol does
 * not declare, leaves out a declared other camera or an `always` positive, or (final) any positive.
 */
export function planOf(protocol: Protocol, manifest: Manifest): Plan<string> {
  const used = new Set<string>();
  const path = (id: string) => {
    used.add(id);
    return manifest.windows[id];
  };
  const targets = protocol.targets.map((target) => ({
    target,
    positives: target.positives.flatMap((declared) => {
      const id = windowId({ video: target.video, ...declared });
      const input = path(id);
      if (input !== undefined) return [{ declared, input }];
      if (declared.required === "always" || manifest.status === "final")
        throw new ManifestRefusal(`the declared positive ${id} is not in the ${manifest.status} manifest`);
      return [];
    }),
  }));
  const others = protocol.otherCameras.map((declared) => {
    const input = path(windowId(declared));
    if (input === undefined)
      throw new ManifestRefusal(`the declared negative ${windowId(declared)} is not in the manifest`);
    return { declared, input };
  });
  const unknown = Object.keys(manifest.windows).filter((id) => !used.has(id));
  if (unknown.length) throw new ManifestRefusal(`the protocol declares no window ${unknown.join(", ")}`);
  return { targets, others };
}

/** The plan with every input read (or transformed) by `f`, in order. */
export async function readPlan<T, U>(plan: Plan<T>, f: (input: T, positive: boolean) => Promise<U>): Promise<Plan<U>> {
  const targets: Plan<U>["targets"] = [];
  for (const t of plan.targets) {
    const positives: Plan<U>["targets"][number]["positives"] = [];
    for (const p of t.positives) positives.push({ declared: p.declared, input: await f(p.input, true) });
    targets.push({ target: t.target, positives });
  }
  const others: Plan<U>["others"] = [];
  for (const o of plan.others) others.push({ declared: o.declared, input: await f(o.input, false) });
  return { targets, others };
}

/**
 * Refuses (ManifestRefusal) a window read for a declaration that it is not: its report.json's video (a loose file's
 * name) must be the declared video, a declared loose file must be a loose file of the declared sha256, and a declared
 * capture must be a capture directory of the declared label whose window starts at the declared start.
 */
export function checkWindow(declared: Declared, w: CalibrationWindow): void {
  const id = windowId(declared);
  if (w.video !== declared.video)
    throw new ManifestRefusal(`the manifest's ${id} is ${w.path}, a capture of ${w.video}, not ${declared.video}`);
  if (declared.start === undefined) {
    if (w.span !== null) throw new ManifestRefusal(`the manifest's ${id} is ${w.path}, not a loose segment file`);
    if (w.sha256 !== declared.sha256)
      throw new ManifestRefusal(`the manifest's ${id} is ${w.path}, of sha256 ${w.sha256}, not ${declared.sha256}`);
  } else if (w.span === null) throw new ManifestRefusal(`the manifest's ${id} is ${w.path}, not a capture window`);
  else if (basename(w.path) !== declared.capture)
    throw new ManifestRefusal(`the manifest's ${id} is ${w.path}, not a ${declared.capture} capture`);
  else if (w.span.startMs !== Date.parse(declared.start))
    throw new ManifestRefusal(
      `the manifest's ${id} is ${w.path}, whose window starts ${new Date(w.span.startMs).toISOString()}`,
    );
}
