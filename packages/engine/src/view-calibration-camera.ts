// One run's calibration of every target camera, from windows already read (TRACKER-DECISIONS.md, "view calibration
// protocol" and its amendments): each window checked against its declaration, each declared positive sorted into a
// positive (wholly within the camera's operating hours, not obstructed), an obstructed window (a negative) or a window
// outside the hours (scored and reported only), then for each camera identity's leave-one-window-out scores, final mask
// and reference, aim's appearance groups, leave-one-out fits and final reference, every negative its two policies name
// (required or reported, as each says; an other-camera capture of this camera under another id reported only), both
// verdicts, and the final calibration only for a camera whose two checks pass.
// Pure: reading is view-calibration-input.ts, writing the report and blobs scripts/calibrate-view.ts.

import { isAbsolute, relative, resolve } from "node:path";
import type { Spec } from "@parallax/core";
import { aim, aimMatches, checkAim, edgeMap, encodeAimReference, regionEdges, type EdgeMap } from "./edge-alignment";
import { EngineRefusal } from "./errors";
import {
  checkView,
  encodeMask,
  encodeReference,
  features,
  windowScore,
  type CellHistograms,
  type Mask,
} from "./sobel-orientation";
import {
  aimMask,
  aimReference,
  aimRule,
  AIM_TOLERANCE,
  appearanceOf,
  calibrate,
  evaluateAim,
  leaveOneOut,
  maskCells,
  maskPicture,
  midpoint,
  nearBoundary,
  overlayCells,
  sunElevation,
  SYNTHETICS,
  thresholdRule,
  TRANSFORMS,
  type AimWindow,
} from "./view-calibration";
import type { CalibrationWindow } from "./view-calibration-input";
import {
  checkWindow,
  ManifestRefusal,
  OBSTRUCTED,
  OTHER_CAMERAS,
  withinHours,
  type CheckPolicy,
  type Plan,
  type OperatingHours,
  type Target,
} from "./view-calibration-protocol";
import type {
  AimNegative,
  CameraReport,
  IdentityNegative,
  OutsideReport,
  PositiveReport,
} from "./view-calibration-report";

const REPO = resolve(import.meta.dir, "../../..");

/**
 * A capture's path as the report shows it: relative to the repository root when it lies inside it, so a report names
 * no machine (its home directory, its user), and is the same bytes wherever the repository is checked out.
 */
const shown = (path: string): string => {
  const r = relative(REPO, path);
  return r === "" || r.startsWith("..") || isAbsolute(r) ? path : r;
};

/** A camera's calibration, for its blobs: identity's mask, reference and threshold, aim's reference. */
export type CameraFinal = {
  identity: { mask: Mask; reference: CellHistograms; threshold: number };
  aim: EdgeMap[];
};

/**
 * A passing camera's blobs (identity's mask and reference, aim's reference) and the spec-shaped view pinning them by
 * sha256, with identity's threshold and AIM_TOLERANCE. Refuses what a spec may not pin (checkView, checkAim).
 */
export function viewOf(final: CameraFinal): { view: Spec["view"]; blobs: Uint8Array[] } {
  const { identity } = final;
  checkView(identity.mask, identity.reference, identity.threshold);
  checkAim(final.aim, AIM_TOLERANCE);
  const [mask, reference, aimReference] = [
    encodeMask(identity.mask),
    encodeReference(identity.reference),
    encodeAimReference(final.aim),
  ];
  const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
  return {
    view: {
      identity: {
        kind: "sobel_orientation_v1",
        mask: sha(mask),
        reference: sha(reference),
        threshold: identity.threshold,
      },
      aim: { kind: "edge_alignment_v1", reference: sha(aimReference), ...AIM_TOLERANCE },
    },
    blobs: [mask, reference, aimReference],
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const local = (ms: number, c: Target) => {
  const t = new Date(ms + c.utcOffsetMinutes * 60_000).toISOString();
  return `${t.slice(0, 10)} ${t.slice(11, 16)} ${c.zone}`;
};
const where = (w: CalibrationWindow) =>
  [w.span ? `sampled sq ${w.sampled.join(", ")}` : "", w.partial ?? ""].filter(Boolean).join("; ");

/**
 * Every target camera of `plan` calibrated under `policies` from w × h pictures, its operating hours `operating`'s
 * (operatingOf, by video). A declared positive is obstructed if declared so (a required
 * negative of its camera wherever a policy names OBSTRUCTED), else a positive if its window lies wholly within the
 * operating hours, else outside them: scored against the final calibration and reported, in no reference, map, P or
 * availability. Transforms are of every declared positive (in the hours or not, obstructed or not). Refused (ManifestRefusal) if a window is not what its declaration says
 * (checkWindow), if two declared positives of a camera overlap, or if a camera has fewer than two positives. `finals`
 * holds a camera only if both its checks pass.
 */
export function calibrateCameras(
  plan: Plan<CalibrationWindow>,
  policies: { identity: CheckPolicy; aim: CheckPolicy },
  operating: ReadonlyMap<string, OperatingHours>,
  width: number,
  height: number,
  log: (line: string) => void = () => {},
): { cameras: CameraReport[]; finals: Map<string, CameraFinal> } {
  for (const { target, positives } of plan.targets) {
    positives.forEach(({ declared, input }, i) => {
      checkWindow({ video: target.video, ...declared }, input);
      const same = positives
        .slice(0, i)
        .find((p) => p.input.span!.startMs < input.span!.endMs && input.span!.startMs < p.input.span!.endMs);
      if (same)
        throw new ManifestRefusal(`positives ${same.input.path} and ${input.path} overlap: one window counts once`);
    });
  }
  const sorted = plan.targets.map(({ target, positives }) => {
    const own = operating.get(target.video);
    if (!own) throw new Error(`${target.name}: no operating hours given`);
    const obstructed = positives.filter((p) => p.declared.obstructed);
    const clear = positives.filter((p) => !p.declared.obstructed);
    const inHours = clear.filter((p) => withinHours(p.input.span!, own.hours));
    const outside = clear.filter((p) => !withinHours(p.input.span!, own.hours));
    return { target, operating: own, declared: positives, positives: inHours, obstructed, outside };
  });
  for (const { target, positives, operating } of sorted)
    if (positives.length < 2)
      throw new ManifestRefusal(
        `${target.name} has ${positives.length} positive window(s) in its operating hours ` +
          `(${operating.group}, UTC ${operating.hours.join(" ")}), not obstructed; calibration needs two`,
      );
  for (const o of plan.others) checkWindow(o.declared, o.input);

  const featuresOf = (pictures: readonly Uint8Array[]) => pictures.map((p) => features(p, width, height));
  const usedBy = (name: string) => ({
    identity: policies.identity.required.includes(name)
      ? true
      : policies.identity.reported.includes(name)
        ? false
        : null,
    aim: policies.aim.required.includes(name) ? true : policies.aim.reported.includes(name) ? false : null,
  });

  const cameras: CameraReport[] = [];
  const finals = new Map<string, CameraFinal>();
  for (const { target: c, declared: all, positives, operating, obstructed, outside } of sorted) {
    const pos = positives.map((p) => p.input);
    const excluded = overlayCells(c.overlays);
    const mask = aimMask(c.overlays);

    // Identity: leave one window out across all positives, and the final reference and mask.
    const posFeatures = pos.map((w) => featuresOf(w.pictures));
    const loo = leaveOneOut(posFeatures, excluded);
    const identityFinal = calibrate(posFeatures, excluded);
    const identityScore = (pictures: readonly Uint8Array[]) =>
      windowScore(featuresOf(pictures), identityFinal.reference, identityFinal.mask);

    // Aim: appearance groups by the sun at each window's midpoint, leave one window out, the final reference.
    const suns = pos.map((w) => sunElevation(c.location.lat, c.location.lon, midpoint(w.span!)));
    const aimWindows: AimWindow[] = pos.map((w, i) => ({
      appearance: appearanceOf(suns[i]!),
      maps: w.pictures.map((p) => edgeMap(p, width, height)),
    }));
    const aimFinal = aimReference(aimWindows, mask);
    let referenceRefusal: string | null = null;
    try {
      checkAim(aimFinal.reference, AIM_TOLERANCE);
    } catch (e) {
      if (!(e instanceof EngineRefusal)) throw e;
      referenceRefusal = e.message;
    }

    const positiveReports: PositiveReport[] = pos.map((w, i) => {
      const ref = aimReference(aimWindows, mask, i);
      const result = aim(w.pictures, width, height, ref.reference);
      log(`${c.name} aim LOO ${w.label}: ${result.fit ? JSON.stringify(result.fit) : "unmeasured"}`);
      return {
        window: w.label,
        path: shown(w.path),
        real: shown(w.real),
        span: { start: iso(w.span!.startMs), end: iso(w.span!.endMs), local: local(w.span!.startMs, c) },
        segments: w.sqs.length,
        sampled: w.sampled,
        midpoint: iso(midpoint(w.span!)),
        sun: suns[i]!,
        appearance: aimWindows[i]!.appearance,
        nearBoundary: nearBoundary(suns[i]!),
        identity: {
          looScore: loo[i]!.score,
          looFrames: loo[i]!.frames,
          looMaskCells: loo[i]!.maskCells,
          inSampleScore: identityScore(w.pictures).score,
        },
        aim: {
          noSibling: ref.noSibling,
          appearances: ref.appearances,
          result,
          matches: aimMatches(result, AIM_TOLERANCE),
        },
      };
    });

    // Negatives: each scored by the checks whose policy names it, required or reported as the policy says.
    const identityNegatives: IdentityNegative[] = [];
    const aimNegatives: AimNegative[] = [];
    const negative = (
      name: string,
      kind: "camera" | "obstructed" | "transform" | "synthetic",
      pictures: readonly Uint8Array[],
      note: string,
      use: { identity: boolean | null; aim: boolean | null },
    ) => {
      if (use.identity !== null)
        identityNegatives.push({ name, required: use.identity, kind, note, ...identityScore(pictures) });
      if (use.aim !== null)
        aimNegatives.push({
          name,
          required: use.aim,
          kind,
          note,
          evaluations: evaluateAim(
            { pictures, width, height },
            aimFinal.reference,
            aimFinal.appearances,
            AIM_TOLERANCE,
          ),
        });
      log(`${c.name} negative ${name}`);
    };

    const cameraUse = usedBy(OTHER_CAMERAS);
    const reportedOnly = {
      identity: cameraUse.identity === null ? null : false,
      aim: cameraUse.aim === null ? null : false,
    };
    for (const { declared, input: w } of plan.others) {
      const same = declared.sameCameraAs === c.video;
      const note = [declared.note, same ? "the same camera under another id: reported" : "", where(w)];
      negative(w.label, "camera", w.pictures, note.filter(Boolean).join("; "), same ? reportedOnly : cameraUse);
    }
    for (const { declared, input: w } of obstructed)
      negative(w.label, "obstructed", w.pictures, `${declared.obstructed!.observed}; ${where(w)}`, usedBy(OBSTRUCTED));
    for (const other of plan.targets.filter((x) => x.target.video !== c.video))
      for (const { input: w } of other.positives)
        negative(w.label, "camera", w.pictures, `${other.target.name} positive; ${where(w)}`, cameraUse);
    for (const t of TRANSFORMS) {
      const use = usedBy(t.name);
      if (use.identity === null && use.aim === null) continue;
      for (const { input: w } of all)
        negative(
          `${t.name}: ${w.label}`,
          "transform",
          t.apply({ pictures: w.pictures, width, height, overlays: c.overlays }),
          "",
          use,
        );
    }
    for (const s of SYNTHETICS) negative(s.name, "synthetic", s.frames(width, height), "", usedBy(s.name));

    const requiredIdentity = identityNegatives.filter((n) => n.required);
    const identityVerdict = thresholdRule(
      loo.map((l) => l.score),
      requiredIdentity.map((n) => n.score),
      maskCells(identityFinal.mask),
    );
    // Outside the operating hours: scored against the final calibration, reported, counted nowhere.
    const outsideReports: OutsideReport[] = outside.map(({ input: w }) => {
      const sun = sunElevation(c.location.lat, c.location.lon, midpoint(w.span!));
      const result = aim(w.pictures, width, height, aimFinal.reference);
      log(
        `${c.name} outside the operating hours ${w.label}: ${result.fit ? JSON.stringify(result.fit) : "unmeasured"}`,
      );
      return {
        window: w.label,
        path: shown(w.path),
        span: { start: iso(w.span!.startMs), end: iso(w.span!.endMs), local: local(w.span!.startMs, c) },
        sampled: w.sampled,
        midpoint: iso(midpoint(w.span!)),
        sun,
        appearance: appearanceOf(sun),
        identity: identityScore(w.pictures),
        aim: { result, matches: aimMatches(result, AIM_TOLERANCE) },
      };
    });

    const aimVerdict = aimRule(
      referenceRefusal,
      positiveReports.map((p) => ({ name: p.window, result: p.aim.result, matches: p.aim.matches })),
      aimNegatives.filter((n) => n.required),
    );
    cameras.push({
      name: c.name,
      video: c.video,
      location: c.location,
      overlays: c.overlays,
      overlayCells: excluded.filter(Boolean).length,
      operating,
      positives: positiveReports,
      outside: outsideReports,
      identity: {
        final: {
          maskCells: maskCells(identityFinal.mask),
          edgedCells: identityFinal.edged,
          stabilityCutoff: identityFinal.cutoff,
          mask: maskPicture(identityFinal.mask),
        },
        negatives: identityNegatives,
        verdict: {
          ...identityVerdict,
          nFrom: requiredIdentity.filter((n) => n.score === identityVerdict.n).map((n) => n.name),
        },
      },
      aim: {
        appearances: aimFinal.appearances,
        mapEdges: aimFinal.reference.map((m) => m.filter((v) => v !== 0).length),
        mapRegionEdges: aimFinal.reference.map((m) => regionEdges(m)),
        referenceRefusal,
        negatives: aimNegatives,
        verdict: aimVerdict,
      },
    });
    if (identityVerdict.verdict === "pass" && aimVerdict.verdict === "pass")
      finals.set(c.video, {
        identity: {
          mask: identityFinal.mask,
          reference: identityFinal.reference,
          threshold: identityVerdict.threshold,
        },
        aim: aimFinal.reference,
      });
    log(`${c.name}: identity ${identityVerdict.verdict}, aim ${aimVerdict.verdict}`);
  }
  return { cameras, finals };
}
