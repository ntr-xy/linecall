// The view calibration protocol as committed data (TRACKER-DECISIONS.md, "view calibration protocol", amended "identity
// and aim, after the split" and "the protocol as committed data"): calibration/view-protocol.json declares the spec,
// the target cameras (video id, name, location, overlay rectangles, every positive window), the other-camera negatives
// with their camera attribution (a loose file also by its sha256, amendment "loose files pinned by content"), and
// each check's required and reported negatives. Its sha256 is recorded in the amendment, and a run's manifest names it
// too: the tool refuses unless all three agree. The manifest only says where each declared window is on this machine,
// and whether the run is provisional or final. Pure but for the two fixed paths: reading them is the tool's.

import { basename, join } from "node:path";
import { z } from "zod";
import { MIN_MASK_CELLS } from "./sobel-orientation";
import type { CalibrationWindow } from "./view-calibration-input";
import { fileRecord, type FileRecord } from "./view-calibration-report";
import { AIM_TOLERANCE, MIN_MARGIN, OverlayJson, overlayCells, SYNTHETICS, TRANSFORMS } from "./view-calibration";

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

export type CheckPolicy = {
  check: "identity" | "aim";
  kind: "sobel_orientation_v1" | "edge_alignment_v1";
  /** Negatives by name: OTHER_CAMERAS, a TRANSFORMS name or a SYNTHETICS name. */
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
      "P = the least leave-one-window-out score over all positives, N = the greatest required-negative window score; " +
      `pass iff P - N >= ${MIN_MARGIN} and the final mask (overlay cells removed) has >= ${MIN_MASK_CELLS} cells; ` +
      "threshold = floor((P + N) / 2).",
  },
  aim: {
    kind: "edge_alignment_v1",
    rule:
      `tolerance maxShift ${AIM_TOLERANCE.maxShift}, maxScale ${AIM_TOLERANCE.maxScale}, maxRoll ` +
      `${AIM_TOLERANCE.maxRoll}; pass iff the final reference passes checkAim, every required negative is unmeasured ` +
      "or outside the tolerance against every map alone and under the kind's map selection, and every positive window " +
      "(leave one out: its group's map rebuilt without it) is measured within the tolerance.",
  },
} as const;

/**
 * Each check's policy from the protocol's declared sets: refused (ProtocolRefusal) unless every name is a declared
 * negative (OTHER_CAMERAS, a TRANSFORMS name or a SYNTHETICS name) and none is listed twice.
 */
export function checkPolicies(sets: { identity: PolicySets; aim: PolicySets }): {
  identity: CheckPolicy;
  aim: CheckPolicy;
} {
  const known = new Set([OTHER_CAMERAS, ...TRANSFORMS.map((t) => t.name), ...SYNTHETICS.map((s) => s.name)]);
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

const Positive = z.strictObject({
  start: Start,
  capture: CaptureLabel,
  /** "always": every run needs it; "final": the final run needs it (a provisional run uses it if the manifest maps it). */
  required: z.enum(["always", "final"]),
});

const Target = z.strictObject({
  name: z.string().min(1),
  video: Video,
  zone: z.string().min(1),
  utcOffsetMinutes: z.int(),
  location: z.strictObject({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }),
  overlays: z.array(OverlayJson),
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
  /** The spec (its hash, decodeSpec's) whose decode recipe and rung every window is read with. */
  spec: Hex64,
  targets: z.array(Target).min(1),
  otherCameras: z.array(OtherCamera),
  policies: z.strictObject({ identity: PolicySets, aim: PolicySets }),
});
export type Protocol = z.infer<typeof Protocol>;
export type Target = z.infer<typeof Target>;
export type Positive = z.infer<typeof Positive>;
export type OtherCamera = z.infer<typeof OtherCamera>;

/** A declared window: a capture (its start and label) or a loose segment file (its sha256). */
type Declared = { video: string; start?: string; capture?: string; sha256?: string };

/** A declared window's id, the manifest's key for it: `<video> <start> <capture>`, or `<video>.ts` for a loose file. */
export const windowId = (d: Declared) =>
  d.start === undefined ? `${d.video}.ts` : `${d.video} ${d.start} ${d.capture}`;

/**
 * The protocol file's bytes parsed and checked: every overlay a rectangle of the grid, every window id once, target
 * videos distinct, no other camera a capture of a target camera, every `sameCameraAs` a target camera, both policies
 * valid (checkPolicies). Refused (ProtocolRefusal) otherwise.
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
  return { protocol, record };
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

/** Refuses (ManifestRefusal) unless the manifest's spec file (its hash, decodeSpec's) is the protocol's spec. */
export function bindSpec(protocol: Protocol, specHash: string): void {
  if (specHash !== protocol.spec)
    throw new ManifestRefusal(`the spec ${specHash} is not the declared spec ${protocol.spec}`);
}

// ---------------------------------------------------------------------------------------------------------------
// The manifest and the run's plan

export const Manifest = z.strictObject({
  /** The protocol file's sha256. */
  protocol: Hex64,
  status: z.enum(["provisional", "final"]),
  /** The spec file's path (the protocol pins its hash). */
  spec: z.string().min(1),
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
