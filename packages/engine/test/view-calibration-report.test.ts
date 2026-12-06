// The view calibration report (F2, F5, F6): it embeds the protocol file's and the manifest's bytes and sha256 and both
// policies, and its Markdown shows every verdict, failure and flag the rules produce. Built here from hand-made results.

import { describe, expect, test } from "bun:test";
import type { AimFit, AimResult } from "../src/edge-alignment";
import { AIM_TOLERANCE, type AimEvaluation } from "../src/view-calibration";
import { checkPolicies, parseProtocol, PROTOCOL_FILE } from "../src/view-calibration-protocol";
import {
  fileRecord,
  nearestAimNegative,
  reportMarkdown,
  toleranceRatio,
  type AimNegative,
  type CalibrationReport,
  type CameraReport,
} from "../src/view-calibration-report";

const result = (fit: AimFit | null): AimResult => ({
  fit,
  measuredFrames: fit ? 5 : 0,
  agree: true,
  validRegions: [9, 8, 9, 9, 7],
  reference: 0,
  measuredByMap: [fit ? 5 : 0],
});
const fit = (tx: number, ty = 0, scalePermille = 0, rollPermille = 0) => ({ tx, ty, scalePermille, rollPermille });
const ev = (against: string, f: AimFit | null, matches = false): AimEvaluation => ({
  against,
  result: result(f),
  matches,
});

const MANIFEST = new TextEncoder().encode('{"status":"provisional"}\n');
const PROTOCOL = parseProtocol(await Bun.file(PROTOCOL_FILE).bytes());
const { identity: IDENTITY_POLICY, aim: AIM_POLICY } = checkPolicies(PROTOCOL.protocol.policies);
const camera = (aimNegatives: AimNegative[]): CameraReport => ({
  name: "Tokyo",
  video: "ErHJBXTmm2Q",
  location: { lat: 35.694, lon: 139.703 },
  overlays: [{ x: 0, y: 0, w: 24, h: 20, what: "weather panel" }],
  overlayCells: 6,
  operating: {
    group: "night",
    service: { from: "2026-12-03", through: "2026-12-15" },
    window: { prerollS: 5, lengthS: 60, postrollS: 5 },
    hours: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
    mask: "0x1fff00",
    nearBoundary: [{ hour: 8, elevation: -6.46 }],
  },
  outside: [
    {
      window: "ErHJBXTmm2Q 2026-12-05T01:00:00.000Z C@95+calib",
      path: "/b",
      span: { start: "2026-12-05T01:00:00.000Z", end: "2026-12-05T01:00:20.000Z", local: "2026-12-05 10:00 JST" },
      sampled: [1, 1, 2, 3, 4],
      midpoint: "2026-12-05T01:00:10.000Z",
      sun: 28.16,
      appearance: "day",
      identity: { score: 838, frames: [838, 836, 832, 838, 838] },
      aim: { result: result(null), matches: false },
    },
  ],
  positives: [
    {
      window: "ErHJBXTmm2Q 2026-12-04T13:29:55.000Z C@95+night",
      path: "/a",
      real: "/a",
      span: { start: "2026-12-04T13:29:55.000Z", end: "2026-12-04T13:31:05.000Z", local: "2026-12-04 22:29 JST" },
      segments: 15,
      sampled: [1, 2, 3, 4, 5],
      midpoint: "2026-12-04T13:30:30.000Z",
      sun: -0.3,
      appearance: "twilight",
      nearBoundary: true,
      identity: { looScore: 860, looFrames: [860, 861, 859, 860, 862], looMaskCells: 70, inSampleScore: 880 },
      aim: { noSibling: true, appearances: ["night"], result: result(null), matches: false },
    },
  ],
  identity: {
    final: { maskCells: 70, edgedCells: 144, stabilityCutoff: 3500, mask: "#".repeat(16) },
    negatives: [{ name: "mirror: w", required: true, kind: "transform", note: "", score: 640, frames: [640] }],
    verdict: { verdict: "pass", p: 860, n: 640, margin: 220, threshold: 750, nFrom: ["mirror: w"] },
  },
  aim: {
    appearances: ["day", "night"],
    mapEdges: [1500, 1400],
    mapRegionEdges: [Array(12).fill(120), Array(12).fill(110)],
    referenceRefusal: null,
    negatives: aimNegatives,
    verdict: {
      verdict: "fail",
      failures: ["positive w: unmeasured"],
      availability: { windows: 0, of: 1, frames: 0, ofFrames: 5 },
    },
  },
});

describe("the report", () => {
  test("a file's record is its bytes as text and their sha256", () => {
    expect(fileRecord(MANIFEST)).toEqual({
      sha256: new Bun.CryptoHasher("sha256").update(MANIFEST).digest("hex"),
      text: '{"status":"provisional"}\n',
    });
    expect(() => fileRecord(Uint8Array.of(0xff))).toThrow();
  });

  test("how near a measured fit comes to the tolerance; unmeasured is never near", () => {
    expect(toleranceRatio(null, AIM_TOLERANCE)).toBeNull();
    expect(toleranceRatio(fit(0), AIM_TOLERANCE)).toBe(0);
    expect(toleranceRatio(fit(8), AIM_TOLERANCE)).toBe(4);
    expect(toleranceRatio(fit(1, 0, 0, -34), AIM_TOLERANCE)).toBe(1);
    const negatives: AimNegative[] = [
      {
        name: "a",
        required: true,
        kind: "transform",
        note: "",
        evaluations: [ev("map 0", fit(8)), ev("selection", null)],
      },
      { name: "b", required: true, kind: "transform", note: "", evaluations: [ev("map 0", fit(0, 4))] },
      { name: "c", required: false, kind: "transform", note: "", evaluations: [ev("map 0", fit(1))] },
    ];
    expect(nearestAimNegative(negatives, AIM_TOLERANCE)).toEqual({
      name: "b",
      against: "map 0",
      fit: fit(0, 4),
      ratio: 2,
    });
    expect(
      nearestAimNegative(
        [negatives[0]!].map((n) => ({ ...n, evaluations: [ev("x", null)] })),
        AIM_TOLERANCE,
      ),
    ).toBeNull();
  });

  test("the Markdown shows the protocol's and the manifest's sha256, both policies, every verdict, failure and flag", () => {
    const report: CalibrationReport = {
      status: "provisional",
      protocol: PROTOCOL.record,
      recorded: ["a".repeat(64), "b".repeat(64), PROTOCOL.record.sha256],
      manifest: fileRecord(MANIFEST),
      read: PROTOCOL.protocol.read,
      ffmpeg: "9.0.2",
      policies: { identity: IDENTITY_POLICY, aim: AIM_POLICY },
      tolerance: AIM_TOLERANCE,
      cameras: [
        camera([
          {
            name: "overlay-mask shift 64 px up: w",
            required: true,
            kind: "transform",
            note: "",
            evaluations: [ev("map 0 (day)", fit(0, -8)), ev("map 1 (night)", fit(0, 1), true), ev("selection", null)],
          },
        ]),
      ].map((c) => ({
        ...c,
        heldOut: [
          {
            feed: "tokyo-yasukuni",
            start: "2026-12-04T11:00:00Z",
            midpoint: "2026-12-04T11:00:30.000Z",
            sun: -55.5,
            appearance: "night" as const,
          },
        ],
        view: null,
      })),
    };
    const md = reportMarkdown(report);
    expect(md).toStartWith("# View calibration — PROVISIONAL");
    expect(md).toContain(`Decode \`${JSON.stringify(PROTOCOL.protocol.read.decode)}\` (the protocol's).`);
    expect(md).toContain(
      `Protocol sha256 \`${report.protocol.sha256}\`, manifest sha256 \`${report.manifest.sha256}\` (both embedded`,
    );
    expect(md).toContain(
      "Protocol sha256 recorded in TRACKER-DECISIONS.md, in order (the last binds): " +
        `\`${"a".repeat(64)}\`, \`${"b".repeat(64)}\`, \`${report.protocol.sha256}\`.`,
    );
    expect(md).toContain(`- **identity** (\`sobel_orientation_v1\`): ${IDENTITY_POLICY.rule}`);
    expect(md).toContain(`  - required: ${AIM_POLICY.required.join("; ")}`);
    expect(md).toContain(
      "| Tokyo `ErHJBXTmm2Q` | 860 / 640 / 220 | pass, threshold 750 | windows 0/1, frames 0/5 | **fail** (1) |",
    );
    expect(md).toContain("-0.30° 2026-12-04T13:30:30.000Z **near a boundary** | twilight |");
    expect(md).toContain("unmeasured (night; **no sibling**; chose 0)");
    expect(md).toContain("- (0, 0, 24, 20) weather panel");
    expect(md).toContain("map 1 (night): (0, 1, 0, 0) 5/5 **MATCH**");
    expect(md).toContain("- positive w: unmeasured");
    expect(md).toContain("P = 860, N = 640 (mirror: w), margin 220: **PASS**, threshold 750.");
    expect(md).toContain("Tolerance maxShift 2, maxScale 34, maxRoll 34. Final reference: map 0 day 1500 edges");
    // The operating hours, the held-out windows' group, the positives outside the hours.
    expect(md).toContain("ratio 0.50 | night: `0x1fff00` |");
    expect(md).toContain(
      "Operating group **night**; UTC hours h in it throughout h:00 − 5 s to (h + 1):00 + 65 s (a window's footage) " +
        "on every day 2026-12-03 through 2026-12-15: " +
        '8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20. Admin manifest `hours`: `"0x1fff00"`.',
    );
    expect(md).toContain("- hour 8: its sample nearest a group boundary is at -6.46° (**near a boundary**)");
    expect(md).toContain("- tokyo-yasukuni 2026-12-04T11:00:00Z: sun -55.50° at 2026-12-04T11:00:30.000Z, night");
    expect(md).toContain(
      "| ErHJBXTmm2Q 2026-12-05T01:00:00.000Z C@95+calib | 2026-12-05 10:00 JST | 1, 1, 2, 3, 4 | " +
        "28.16° 2026-12-05T01:00:10.000Z | day | **838** | 838, 836, 832, 838, 838 | unmeasured 0/5 | not within |",
    );
  });
});
