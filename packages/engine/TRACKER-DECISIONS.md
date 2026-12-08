# Tracker decisions

A dated log of the tracker rules tried on the development windows, written before each result is known. Every figure
here is **in-sample**: the three Tokyo dev windows (w1 22:44Z, w2 23:37Z, night 20:30Z, 3 Dec 2026) were used to
choose between rules, so none of these numbers is an accuracy claim. Accuracy is measured once, on held-out
hand-counted windows, against a frozen commit.

Commit hashes quoted here from before 7 December 2026 predate a history rewrite; [docs/HISTORY.md](../../docs/HISTORY.md)
maps each one to its commit now.

## 2026-12-04 — amendment to architecture §12: side-ambiguity joins

### What was tried before (three variants on dev so far)

All on the committed dev dumps (`test/dumps/*-640x320.jsonl.gz`, explicit conversion pixels), against the hand counts
of models/export/RESULTS.md §3.2 (w1 38 = 27/11, w2 52 = 33/19, night 5 = 4/1):

1. **greedy_iou_v1** (no joins): w1 39 (miss 1.68 s flatbed, extra 37.82 s bus, extra 40.61 s box truck), w2 52,
   night 5.
2. **v2 by copy** (a birth copies an overlapping track's side and counted flag; commit 0101d73): w1 40 (adds a double
   at 22.53 s: a bus's front box born in the band inherits "above, not counted" and counts after the bus), w2 52,
   night 5 (measured on the earlier pixel pipeline; superseded).
3. **v2 shared vehicle identity** (a birth joins any overlapping live or recently lost vehicle; tracker commit
   e48a05c, goldens at 057d4d9): w1 37 (miss 4.84 s), w2 51 (miss 52.46 s), night 5. Both misses are a queued vehicle
   joining the vehicle ahead of it far above the line (join census, distance in 1e-4 of frame height):
   - w1: `join t=-867ms track 33 -> 28 distance -2267` (the car crossing at 4.83 s joins the car crossing at 3.29 s)
   - w2: `join t=48833ms track 85 -> 79 distance -1929` (the car crossing at 52.45 s joins the bus crossing at 50.98 s)

### The rule adopted (one iteration only)

A birth joins an overlapping live or recently lost vehicle (IoU ≥ iouMin or containment ≥ contain against its last
box) **only when its own position cannot separate it from that vehicle**: its anchor is inside the hysteresis band,
or it lies on the opposite side of the line from the vehicle's current known side. If the vehicle's side is unknown
and the birth is outside the band, there is no join. Implemented as `greedy_iou_v2` (no v2 spec has been registered
on-chain); each join is reported with its reason (`band` or `opposite_side`).

Note: before this amendment the rule was replayed once through the evaluation hook (`scripts/evaluate.ts` with
`scripts/candidates/join-when-indistinguishable.ts`, commit 1ee5857), so the prediction below is informed by that run.

### Pre-run prediction (the 640x320 dev dumps)

- **w1: 39**, with exactly one error against the hand count: an **extra at 37.82 s** (the bus counted by both its
  front and whole boxes). The flatbed at 1.68 s is counted, down; the box truck at 40.61 s is not doubled; the car at
  4.84 s is counted.
- **w2: 52**, event for event as greedy_iou_v1.
- **night: 5**, event for event as greedy_iou_v1.

If the implemented rule's events differ from this in any way, it is not iterated: greedy_iou_v1 becomes the primary
tracker and this rule the comparator, and the outcome is recorded here.

### Known failure modes of the rule

- Same-side whole/part doubles remain: two boxes of one long vehicle born on the same side (like the bus at 37.82 s)
  are separate vehicles and can both count.
- An opposite-side join counts at the birth frame: the joining track has no previous observation, so the crossing time
  is that sample's frame, not an interpolated zero crossing.
- A distinct oncoming vehicle born across the line from a vehicle it overlaps merges with it and is not counted
  separately.
- A parent whose side is still unknown (it has only been seen inside the band) never takes a birth outside the band.

### Outcome (recorded after the run)

The implementation (a0c24e4) replayed the committed 640x320 dev dumps to exactly the predicted events: w1 39 (28
down / 11 up) with one error, an extra at 37.82 s (the bus counted by its front box at 37.74 s and its whole box at
37.82 s); the flatbed counted down at 1.43 s, the box truck counted once, the 4.84 s car counted; w2 52 and night 5,
event for event as greedy_iou_v1. **The side-ambiguity rule is the primary tracker; greedy_iou_v1 is the comparator.**
Joins on the dev windows: w1 3 (band at 1.33 s and 22.33 s, opposite_side at 40.43 s), w2 1, night 3.

In-sample freeze check: the replay is pinned event for event (test/golden.json); the one hand-count discrepancy is on
the known-error list with its cause; per window the errors are no worse than v1 (w1 1 vs 3, w2 0 vs 0, night 0 vs 0)
and within ±1. On the 640x640 dumps (comparison only) the rule gives w1 40, w2 52, night 5.

Freeze candidate: **a0c24e4**, spec `specs/d69b31465d76d6add3681e08de573545d72a1c725cc40a0b278ab421e733f8aa.json`
(unchanged bytes: the v2 schema is the same, only the rule behind the kind changed; no v2 spec was ever registered).

### Freeze bundle

- **Tracker:** greedy_iou_v2 (side-ambiguity joins); band 60 (1e-4 of frame height, ±0.006); iouMin 200; contain 800;
  maxAgeSamples 4. Comparator: greedy_iou_v1 with the same band, iouMin and maxAgeSamples.
- **Sampling:** every 3rd frame at 30 fps (10 fps), anchored on the stream's absolute frame number
  (floor(first PDT × fps / 1000)); window 60 s with 5 s pre- and post-roll; crossings count iff their interpolated time
  is in [start, start + 60 s).
- **Geometry:** line [2500, 7600, 8000, 7600]; ROI [2300, 5000, 8200, 9800] (1e-4 frame units, 1280×720 rung,
  avc1.4d401f, 30 fps).
- **Detector:** YOLOX-m 640x320, sha256 255ab6b6f02ffd49da9f5d31901060b7de53cd08f2a45c1edd3e4628e84bd074, input
  [640, 320]; conf 300; classes [2, 5, 7] (car, bus, truck); NMS: IoU > 500 or containment > 800 suppresses, score
  order; onnxruntime-node 1.31.1, CPU, 8 intra-op threads, graph optimization all; native binaries pinned by sha256
  (darwin-arm64: binding 95ab5698…, libonnxruntime 9a362365…).
- **Decode:** ffmpeg 9.0.2 (Homebrew 9.0.2_1, darwin-arm64), SIMD off, one thread, bit-exact, fed the segments' video
  payloads; convert: accurate rounding, bilinear chroma, no full chroma interpolation, bt709, tv; resize: bilinear;
  decode self-test sha256 4eee9a0e6f21827109003e486de14a94c8697b2efe7749d1dfa8204ae717d21d.
- **Dumps (gzip sha256):** tokyo-w1-640x320 86a3e528…ce56e, tokyo-w2-640x320 a0088f48…aabad, tokyo-night-640x320
  4f74f6b7…369e8; comparison: tokyo-w1-640x640 817b24a7…58378, tokyo-w2-640x640 7592dc5a…ef5e9, tokyo-night-640x640
  1c76212a…2c6 (full values in test/golden.json).
- **Scorer:** `src/replay.ts compareToTruth`: each counted event matches the nearest unmatched hand-counted crossing
  in the same direction within 350 ms; an unmatched event with an unmatched opposite-direction crossing within 350 ms
  is a wrong direction, otherwise an extra; unmatched crossings are misses.
- **Pooled error:** (misses + extras) / hand-counted vehicles, over all scored windows; wrong directions reported
  separately and not gating.
- **Window exclusion and adjudication (proposed by workstream B, to confirm):** a held-out window is scored iff the
  engine gives an ok Reading for it (feed failures are reported, not scored); hand counts are blind slit-scan counts of
  every source frame under models/export/RESULTS.md §3.1's rules (cars, buses, trucks in traffic lanes; motorbikes and
  kerb pedestrians excluded; direction by lane; a vehicle belongs to the window iff its anchor row is in [0, 60 s));
  any crossing within ±0.3 s of a window edge, and any blob the counter marks unclear, is adjudicated on the frames
  before the engine's output is seen; no window is dropped after scoring.
- **Outcome rule:** primary passes → ship it; primary fails and v1 passes → ship v1, described as "selected on
  held-out, unconfirmed"; both fail → no accuracy claim.

## 2026-12-04 — bug fix: a track's side is its own (review of 1c47a20, H2)

### The bug

In a0c24e4 a vehicle held one side, and every track of the vehicle overwrote it on each observation outside the band,
including observations outside the line segment. So a vehicle could count without any track crossing: a child born on
the opposite side beyond the end of the segment flips the shared side, and the parent, which never left its own side,
then counts in the child's direction (review probe A).

### The fix (not a rule change)

Each track keeps its own side, initialised at birth from the side of the track it joins (unknown for a track that
joins nothing). Only the counted flag is shared by the vehicle. A count requires the counting track itself to leave
its previous side while its anchor projects inside the segment. A join's `opposite_side` test compares the birth with
the side of the track it overlaps. A census in the diagnostics classifies every count by how the counting track's
previous side was known (its own observation, or inherited at a join); a count by a track whose own last side equals
the counting side must never happen.

### Pre-run prediction

**The dev replay is identical, event for event, to a0c24e4 on all six dumps** (640x320 and 640x640, w1, w2 and night,
under greedy_iou_v2; greedy_iou_v1 is untouched by construction), and the join census lines are unchanged. If the
replay differs at all, the fix is not adjusted: the difference is reported and the decision deferred.

### Outcome (recorded after the run)

As predicted: the six dumps replay under both trackers to exactly a0c24e4's events, and the join census lines are
identical (compared as JSON, every event and every join line). Count census (counts made anywhere in the
70 s of footage, so including the rolls), greedy_iou_v2 on 640x320: w1 51 crossed / 1 inherited, w2 56 / 1, night
8 / 1; on 640x640: w1 52 / 1, w2 56 / 1, night 8 / 1; `unchanged` 0 everywhere. The fix is commit f4a1269.

## 2026-12-04 — known failure mode added (review of 1c47a20, M1): the queued follower

Not new behaviour; a cost of the side-ambiguity rule that the list above missed. In a queue, a leader crosses and
counts and is then just below the band, slowing. The follower behind it, moving the same way, is first detected
(after being occluded) above the band with its box largely inside the leader's: it is on the opposite side of the
leader's track, so it joins the leader's vehicle (`opposite_side`), which has already counted, and its own crossing is
never counted. greedy_iou_v1 counts it. Pinned in test/tracker-v2.test.ts (review probe C). On the 640x320 dev dumps
there are two opposite_side joins, the w1 box truck at 40.43 s (a true duplicate) and one in w2's post-roll at
61.73 s; none swallowed a hand-counted vehicle (w2 is 52 under both trackers, event for event), so the frequency of
this undercount is unknown from dev: **the held-out comparison of the primary against greedy_iou_v1 arbitrates it.**

## 2026-12-04 — the scorer, declared before any held-out truth is unsealed (review of 1c47a20, H1)

Supersedes the freeze bundle's **Scorer** item. The earlier scorer paired each counted event with the nearest unpaired
hand crossing within 350 ms, in event order; that is not a maximum matching (two down events at 1.00 s and 1.10 s
against crossings at 0.70 s and 1.05 s gave a miss and an extra instead of two pairs).

- **Matching** (`src/replay.ts compareToTruth`): per direction, a maximum-cardinality matching in time: events in
  time order, each taking the earliest unpaired hand crossing within the tolerance (optimal because every event's
  window has the same width). Leftover events are then matched the same way against leftover crossings of the other
  direction (`wrong_direction`); what remains is `extra` (events) and `miss` (crossings).
- **Tolerance** (`matchMsOf(spec)`), derived from the tracker, not fitted: the worst-case timing error of a count the
  tracker times without interpolation. A join-timed count (an `opposite_side` join, or a `band` join whose track never
  crosses the line itself) is timed at the sample that counts it. The vehicle was last seen on its old side by the
  parent track, which may have been lost for up to maxAgeSamples samples before the birth; the joining track counts at
  the birth (`opposite_side`) or, for a vehicle that clears the band within a sample, at the next sample (`band`). So
  the true crossing is at most (maxAgeSamples + 1) sample intervals before the count; the hand count's resolution adds
  one source frame. For the frozen spec: ceil(((4 + 1) × 3 + 1) × 1000 / 30) = **534 ms**. An interpolated count of a
  track lost for up to maxAgeSamples is within the same bound. Not covered: a vehicle that dwells inside the band
  (±0.6% of frame height) for more than a sample is counted late by the dwell. For reference, the one join-timed count
  among the dev hand-counted vehicles (the w1 flatbed, band join) is 250 ms early.
- **Pass rule** (`verdictOf`): every scored window's count within ±1 of its hand count, and pooled misses + extras
  (doubles and false positives) ≤ 2% of the hand-counted vehicles; wrong directions reported, not gating.
  `scripts/score.ts` prints the verdict of the primary and of the comparator (greedy_iou_v1, same iouMin and
  maxAgeSamples) and the outcome under the outcome rule; it takes no configuration overrides.
- **Dev under the new scorer** (in-sample): unchanged from the old one, error for error. Primary: w1 +1 (extra at
  37.82 s), w2 0, night 0, pooled 1/95 = 1.05%: PASS. Comparator: w1 +1 (miss 1.68 s, extras 37.82 s and 40.61 s),
  pooled 3/95 = 3.16%: FAIL.

## 2026-12-04 — freeze candidate after the review of 1c47a20

**Freeze candidate: b1e4584** (engine 0.2.0), spec
`specs/d69b31465d76d6add3681e08de573545d72a1c725cc40a0b278ab421e733f8aa.json` (bytes unchanged). The freeze bundle
above stands except:

- **Tracker:** per-track sides (f4a1269); the dev replay of all six dumps under both trackers is identical, event for
  event and join for join, to a0c24e4 (re-checked at b1e4584).
- **Decode:** every decoded frame is counted against the access units fed in; a segment must start with an IDR
  slice; five decode self-tests (sha256 prefixes: accurate conversion 4eee9a0e, bt601/pc against bt709/tv tags
  1a132961, fast rounding and SIMD off ae087a52, spec geometry 6e48b556, select phase 2 dcd86d69; full values in
  src/decode.ts).
- **Scorer and pass rule:** as declared in the scorer section above (maximum matching, 534 ms, verdictOf).
- **Dumps (gzip sha256)**, regenerated with engine 0.2.0 (rows byte-identical to the previous dumps; the headers'
  engine version and the stale reading values of w1 and w2 640x320, 37 and 51 from the shared-identity tracker, are
  now 39 and 52): tokyo-w1-640x320 9e91ea89…, tokyo-w2-640x320 88c596d3…, tokyo-night-640x320 5873f616…;
  comparison: tokyo-w1-640x640 f928662b…, tokyo-w2-640x640 0d3e8141…, tokyo-night-640x640 3096ee4e… (full values in
  test/golden.json).
- **Superseded spec:** specs/b779fb27….json (the spec the live Tokyo feed is registered with) is kept under its
  hash; this engine refuses it by name (exit 78). The switch to d69b3146… is a re-registration after merge.

## 2026-12-04 — sobel_orientation_v1, declared before calibration

The view check that proves a stream is the spec's camera once the video id leaves the spec (source-locator slice 2).
Its definition is the header of `src/sobel-orientation.ts`, pinned by the kind name: a spec supplies only a mask, a
reference and a threshold, and any change to the definition is a new kind. This entry is written before any
calibration (slice 3: the Tokyo and Jackson references, masks and thresholds); no held-out window was decoded.

### The definition, in brief

- **Pixels:** the decoded luma (Y) plane as coded, through the pinned decoder (`pixelFormat: "luma"`:
  `extractplanes=y`, no conversion). Not ffmpeg's gray conversion: on the Boston vector its pixels depend on the
  spec's matrix and range (bt709/tv and bt601/pc give different bytes; only bt601/pc equals the Y plane). A sixth
  decode self-test pins the luma plane (ddc9f586…, the same bytes as raw `yuv420p`'s first plane).
- **Frames:** the first frame (an IDR picture) of five segments evenly spaced over the window's fetched segments
  (positions floor((2k + 1) × N / 10)), each decoded on its own; a segment decodes to the same frames alone as within
  the window. Five, not more: each costs a decode of its whole segment (decoding cannot start mid-segment), and with
  Tokyo's 5 s segments nine would re-decode 9 of 14. Frame scores within a window varied by under 15 milli on dev.
- **Features:** 160×90 grid by b×b box means rounded half up (160b × 90b pictures only); integer Sobel on the
  interior; weight |gx| + |gy|, floor 32 (a step of 8 grid levels; well above the residue of H.264's 8×8 blocking,
  whose steps sit exactly on grid-pixel boundaries at 720p); 8 sign-agnostic orientation bins centred on 0°, 22.5°, …
  (so horizontal and vertical structure, the commonest in street scenes, sits mid-bin rather than on a boundary), by
  integer comparison with round(4096 × tan) of the boundaries; 16×9 cells of 10×10 grid pixels, each normalized to sum
  4096 by largest remainder, or all zero (no edges).
- **Score:** histogram intersection over the mask's cells, milli; a cell with no edges in the frame scores 0 (a black
  frame scores 0). Window score: the median of the five. Match iff score ≥ threshold (core's viewMatches).
- **Reference rule** (`buildReference`): a cell with edges in a strict majority of the frames is the renormalized sum
  of those frames' histograms; other cells have no edges. Every mask cell must have edges in the reference.
- **Blobs:** `specs/blobs/<sha256>.bin`, tagged binary formats (`parallax/view/sobel_orientation_v1/mask/v1`,
  `…/reference/v1`), one encoding each; missing, altered or malformed blobs refuse the spec (exit 78).

### A sanity probe, not a calibration

Run once, before this entry, to check the shape works at all (dev captures only: Tokyo w1 22:44Z, w2 23:37Z and
night 20:30Z of 3 Dec; NYC `ZxCeWQ3Lcig` and Boston `exkU6Rjn0vM` 22:48Z). Six segment-first frames each; reference
from w1's six; no mask (all 144 cells). Frame scores: w1 913–928, w2 818–829, night 797–802, NYC 455–620, Boston
386–393; w2 shifted 32 px 765–773, shifted (80, 40) px 654–664, zoomed 1.15× 734–739; a black frame 0. Floors 16 and
64 moved every figure by under 40 milli and kept the order; the floor stayed 32. Nothing else was tried.

### Known limits

- It proves the camera, not the time: a time-shifted restream of the same camera passes.
- A small re-aim (32 px at 720p, 4 grid pixels) still scores near the dev night windows' level; whether a moved view
  fails is decided by slice 3's threshold, mask and margin, measured on declared negatives.
- Scenes whose structure goes dark (unlit night, snow cover) lose cells to "no edges", which score 0: the reference
  and threshold must be calibrated across the lighting the feed runs in.
- Cost: on Tokyo w1 (5 s segments) the check took 1.8 s CPU per window (five single-segment decodes; features about
  5 ms a frame), against 8.4 s for the detection decode of the same 12 segments (model load included), before
  inference. Measured with the machine under load (load average about 17).

## 2026-12-04 — amendment to sobel_orientation_v1 (review of slice 2), still before calibration

- **What a spec may pin:** a mask of at least **36 cells** (a quarter of the picture) and a threshold of **1..1000**;
  the engine refuses anything else (exit 78). 0 would match every window, a black one included. 36 because one cell
  then moves a frame score by at most 1000 / 36 < 28 milli, so the probe's gap of about 180 milli between the same
  camera at night and the nearest other camera takes at least 7 cells changing completely, in at least 3 of the 5
  frames: a handful of cells (a sign, a lit window, a passing bus) cannot decide a match.
- **Interior only, enforced:** a read outside the 160×90 grid is an error, not a 0; tests put steps beside each border.
- **Known limitation, for calibration to measure with declared negatives:** the reviewer measured, against a
  single-frame reference, 627–646 for the same picture under 8–16 px block noise and 819 for a 32 px shift. The view
  check separates cameras; whether it separates a degraded or slightly moved view of the same camera from the
  reference view depends on slice 3's reference (many frames), mask and threshold, and must be shown on declared
  negatives before the threshold is frozen.

## 2026-12-04 — view calibration protocol (declared before any calibration score)

How sobel_orientation_v1's mask, reference and threshold are calibrated for a camera (source-locator slice 3). Written
and committed before any calibration score was computed; no held-out window has been read. The rules are those of
`scripts/calibrate-view.ts` (its pure parts in `src/view-calibration.ts`, unit-tested on synthetic features). Nothing
below is tuned on the results of either run (rule 7). Integer arithmetic throughout, like the kind.

0. **Held-out data is refused by name.** Capture directories are `<session>@<itag>[+<tag>]`. The tool refuses any
   input whose path has a component tagged `heldout` (or containing `heldout` at all) before touching the filesystem,
   and it never lists a directory: a capture's segments are read by sq from its own `report.json`.
1. **Frames.** Each window contributes exactly the frames the engine's view check uses, through the engine's own
   functions (`view.ts`, the same code `SobelOrientationV1.check` runs): of the window's N segments, positions
   floor((2k + 1) × N / 10), k = 0..4, each segment's first frame decoded on its own as the luma plane through the
   pinned decoder (after the decoder's self-test), at the rung's full size. A window's segments are core's
   `selectWindow` over the capture's own segment list for the capture's span; each is validated as a source validates
   it (`validateSegment` at the rung). For a 70 s capture starting 5 s before its window that span is exactly the
   engine's tracking range; for a 20 s `calib` capture (4 segments) or the 10 s Jackson probe (2), the same formula
   is applied to its N segments (repeats allowed, as in the engine for N < 5). A loose `.ts` file (westframes) is a
   window of one segment: five copies of its first frame. A window's five frames are its five sampled positions,
   repeats included, so every window weighs five frames wherever frames are pooled.
2. **Positives** of a camera = every non-held-out capture window of that camera (Tokyo `ErHJBXTmm2Q`; Jackson Town
   Square `3MUS7A8OTXo`), one capture directory per window, listed in the report with its local time of day (JST,
   MST). When a window was captured more than once, the capture used is session C itag 95 whose span is the window's
   full tracking range (70 s from 5 s before the window), the first by tag name if several; a 60 s capture of the
   same window is the same window and is not used. Provisional Tokyo positives: 2026-12-03 20:30Z, 22:44Z, 23:37Z
   (`C@95+roll` of 20:29:55, 22:43:55, 23:36:55), 2026-12-04 13:30Z, 14:30Z, 15:30Z (`C@95+night`). Provisional
   Jackson positives: 16:43Z (`C@95+probe`, 2 segments) and 17:30Z (`C@95+dev`), plus any `calib` capture that exists
   at run time.
3. **Generalization score** of a positive window = its window score (median of its five frame scores, the kind's
   aggregation) against the reference built by `buildReference` from the frames of all OTHER positive windows of that
   camera (leave one window out), under the mask built by rule 4 from those same other windows. At least two positive
   windows are needed; with two, each score rests on a single other window, which is weak evidence and is reported as
   such. The final reference and mask are built the same way from all positives.
4. **Mask rule** (automatic, no hand-editing). Given the reference frames and their reference R: a cell's per-frame
   similarity is Σ_b min(frame[c][b], R[c][b]) (0..Q; 0 when the frame has no edges in c). A cell is in the mask iff
   (a) it has edges in a strict majority of the reference frames (equivalently, R has edges in it), and (b) its
   stability, the median over the reference frames of its per-frame similarity, is ≥ the median of the stability of
   all cells satisfying (a). The median of an even count is the lower one (element floor((n - 1) / 2) ascending). This
   drops overlay text that changes every second and road with moving traffic without drawn regions. A mask of fewer
   than 36 cells (MIN_MASK_CELLS) is reported; nothing is lowered. A leave-one-out mask under 36 cells still scores
   (it is reported); a final mask under 36 cells makes the camera's verdict **insufficient** (the engine refuses it).
5. **Negatives**, all scored against the camera's final reference and mask (a transformed positive is thus scored
   against a reference that includes its own untransformed frames: the harder case). Required to FAIL:
   (a) every other camera available, every window of it captured, one capture per window (session C itag 95 where
   it exists): NYC `ZxCeWQ3Lcig` (20:40Z C@95+roll2, 22:48Z C@95, 23:37Z A@232, the same 720p rung), Boston
   `exkU6Rjn0vM` (22:48Z C@95), Jackson North Cache `YALaT1P39xs` (probe; the same square from another camera, the hard case), Jackson PTZ
   `B_waF26In9o` (probe), every `.ts` in spikes/scratch/westframes/ that is another camera, and each target camera's
   positive windows scored against the other target camera's reference. **Correction to the brief, declared here:**
   westframes/`DoUOrTJbIu4.ts` is the Jackson Town Square camera under its previous video id (spikes/FINDINGS.md,
   "Jackson Hole windows": same camera, identical framing), so it is not another camera for Jackson; for Jackson it is
   scored and reported (expected to match), for Tokyo it is a required negative.
   (b) transforms of every frame of every positive window, applied to the luma plane before features, each transform
   of a window being one negative window: translation by 64 px in each of 4 directions (the picture content moves by
   64 px; vacated pixels repeat the nearest source edge pixel), zoom 1.25× about the centre (nearest neighbour: source
   x = floor((W × n + (2x + 1 - W) × d) / (2n)) for zoom n/d, likewise y), horizontal mirror.
   (c) synthetic pictures at the rung's size, five frames each: uniform grey (128), black (0), per-pixel noise (each
   pixel a uniform level 0..255), random block textures of 8 px and 16 px blocks (each block one uniform random
   level), a 16 px checkerboard (0/255). Random levels come from xorshift32 with a fixed seed per picture.
   **Reported, not required to fail:** translation by 16, 32 and 48 px (4 directions each) and zoom 1.1×.
6. **Threshold rule.** P = the minimum generalization score over the positives; N = the maximum window score over the
   required negatives. Pass iff P - N ≥ 100 milli, and then threshold = floor((P + N) / 2). If P - N < 100,
   sobel_orientation_v1 is declared insufficient for that camera: it is reported and calibration stops for that
   camera; no constant, mask or rule is tuned.
7. **Provisional and final.** The final reference, mask and threshold are produced only once every declared
   calibration capture exists (the last, Jackson 2026-12-05T21:00Z; run about 21:10Z). The run of 2026-12-04 is
   PROVISIONAL: it informs whether v1 is adequate; its blobs are not committed and its numbers fix nothing.

### Amendment, still before any calibration score

The tool's first run stopped at its first positive, before scoring anything: the `C@95+roll` captures of 3 Dec
(20:29:55, 22:43:55, 23:36:55) start 4.5 s late (the older capture script kept only segments starting inside the span),
so they do not hold the window's tracking range; the `C@95+roll2` captures of the same windows do. Rule 2 meant the
capture that holds the full tracking range, so the Tokyo positives of 3 Dec are the `C@95+roll2` captures. A positive
must hold its whole span (the tool refuses one that does not). A negative capture that does not hold its whole span (the
60 s captures of 3 Dec 22:48Z and 23:37Z start up to 1.4 s late) is read as its own segments overlapping the span (one
unbroken run), rule 1's formula applied to them, and is marked partial in the report.

## 2026-12-04 — edge_alignment_v1, the aim check, declared before any measurement on real captures

The view check splits into **identity** (`sobel_orientation_v1`: "the same camera?") and **aim** (`edge_alignment_v1`:
"pointed the same way, at the same zoom?"; architecture §12, "View check split into identity and aim"). The
provisional calibration showed why: v1's per-cell orientation histograms are shift-tolerant by design, so a 64 px
re-aim of Tokyo scored 791 against own-camera windows at 830. A re-aimed or re-zoomed camera moves the counting line
against the road and silently corrupts counts, so aim measures displacement and scale directly. Its definition is the
header of `src/edge-alignment.ts`, pinned by the kind name: a spec will supply only the reference blob's sha256 and the
two tolerances (wired in slice 4); any change below is a new kind. This entry is committed before the kind has been run
on any real capture; every figure in it comes from synthetic pictures (`test/edge-alignment.test.ts`).

### The definition, in brief

- **Frames and pixels:** the same five pictures as identity (`viewPictures`), the same 160×90 grid, Sobel, magnitude
  floor and orientation bins (`downscale` and `forEachEdge`, exported from sobel-orientation.ts without changing it;
  its pinned features hash did not move). An edge map holds 1 + bin per interior edge pixel.
- **Reference:** pixel p is a reference edge iff its 16×9 cell is in the aim mask and it is an edge in a strict
  majority of the reference frames; its bin is its commonest bin among them (lowest on a tie). Moving traffic drops out
  by the majority.
- **Match:** a reference edge matches a frame edge at the shifted position whose bin is the same or a neighbour (±1,
  cyclic): orientation near a bin boundary wanders with lighting; position is what is measured.
- **Scale steps:** the reference is also tried zoomed about the grid's centre by σ ∈ {-300, -200, ..., +300} permille
  (nearest pixel). Added after the suggested design failed on synthetic 1.25× zooms: without them a zoom smears each
  region's shift by 10 grid pixels across the region and no region stays distinct (all 12 invalid); with them 1.25×
  measures 250 and 1.1× 100.
- **Regions:** 4 × 3 regions of 40 × 30 grid pixels (4 × 3 cells each). Per frame, step and region, the shift in
  [-12, 12]² (S = 12 grid pixels, 96 px at 720p; a 64 px re-aim is 8) landing the most of the region's reference edges
  on a matching frame edge; ties to the smallest |dx| + |dy|, then dx, then dy. **Valid** iff peak ≥ 32 matched edges
  and 4 × rival ≤ 3 × peak, the rival being the best count 3 or more grid pixels (Chebyshev) from the peak. A
  distinctness test rather than a fraction of the reference: at night fewer reference edges are visible at all, which
  must not by itself void a region, whereas noise, one dominant orientation (the aperture problem) or a repeating
  facade leaves rivals as high as the peak.
- **Frame fit:** the step with the most valid regions (ties: smallest |σ|, then smallest σ); measured iff ≥ 4 valid
  regions. tx, ty = lower medians of the valid regions' shifts (grid pixels, +x right, +y down). scalePermille = the
  lower median over pairs of valid regions in one row (σ + round(1000 Δdx / Δx)) or one column (σ + round(1000 Δdy /
  Δy)), rounded half up; same row or column only, so a small roll is not read as zoom.
- **Window:** measured iff a strict majority of its frames (3 of 5) is measured; tx, ty and scale are each the lower
  median of the measured frames' values. Grid pixels rather than frame fractions: the grid is 160×90 at every rung, so
  a grid pixel already is a fixed fraction of the frame (1/160 of its width, 1/90 of its height), and integers stay
  exact.
- **Match:** measured, |tx| ≤ maxShift, |ty| ≤ maxShift and |scale| ≤ maxScale. A spec may pin maxShift 0..6 and
  maxScale 0..150 (the inner half of each search): on synthetic scenes a re-aim beyond S (13 to 32 grid pixels)
  measured either at least 8 on the moved axis or not at all, so a tolerance of half the reach keeps it failing. The
  reference must have ≥ 4 regions of ≥ 32 edges. Refusals exit 78 like identity's.
- **Blob:** `parallax/view/edge_alignment_v1/reference/v1\n`, u8 160, u8 90, u8 8, then 14 400 bytes (0 or 1 + bin).
  One encoding: wrong tag, dimensions, bins or length, a value above 8 or an edge on the grid's border is refused.
  Stored and loaded by sha256 exactly as identity's blobs (`storeBlob`, `loadBlob`).

### Decisions

- **The aim mask is its own, and is baked into the reference.** Identity's mask keeps the most stable cells, which
  include a burned-in clock or logo: stable appearance, rightly evidence of identity, but it does not move when the
  camera does and would vote "unmoved". So aim has its own mask, applied when the reference is built: the reference
  blob is exactly the set of pixels that vote, one blob instead of two, and it cannot disagree with a separate mask.
  Only the reference is masked, not the frame: after a re-aim, scenery moves into what were masked cells and must still
  be found there. How the aim mask is drawn is calibration's rule (slice 3a').
- **Not enough evidence does not match.** An unmeasured window is exactly the case in which a moved camera cannot be
  ruled out (a large re-aim, or a view showing new structure, leaves no region distinct), and a reading that should not
  have been counted is worse than one not counted. The cost is availability, not correctness; calibration measures how
  often night falls here, and if it is often, that is a finding about the kind, not a reason to let unmeasured windows
  pass.

### Synthetic evidence (before any real capture)

On a scene of 400 random rectangles (1280×720), against a reference of that one picture: every shift of whole grid
pixels up to the boundary (±8, ±12, mixed) is recovered exactly with scale 0; zoom 1.1× → 100, 1.25× → 250; black,
flat, per-pixel noise, 8 and 16 px block textures and an unrelated scene → unmeasured. An overlay over half the
regions that stays put while the scene moves 8 grid pixels measures 0 unmasked and 8 masked. About 100 ms of CPU per
frame on this dense scene (7 steps × 12 regions × 625 shifts); real frames have fewer edges.

### Known limits

- It proves aim relative to the reference's scenery, not identity: it runs alongside sobel_orientation_v1, not
  instead of it.
- A re-aim beyond S is not measured faithfully (see the tolerances above); a rotation (roll) is not measured at all.
- Scenes with little stable structure, or nights that hide it, leave windows unmeasured, which fail.

### Sanity probe

Run once after this entry was committed (4f95447), on dev captures only (no `heldout` directory; refused by name), and
nothing was changed afterwards. Tokyo's six non-held-out windows (3 Dec 20:30Z, 22:44Z, 23:37Z `C@95+roll2`; 4 Dec
13:30Z, 14:30Z, 15:30Z `C@95+night`; 05:30 and 22:30–00:30 JST dark, 07:44 and 08:37 JST daylight), five pictures
each through `viewPictures` (decoder self-test passed). Mask: all cells (drawing the aim mask is calibration's rule;
Tokyo has a weather/clock overlay in the top-left, about region 0, which this probe did not mask). The reference from
all 30 frames has 833–1078 edges per region.

| window | in-sample (tx, ty, scale), measured frames | leave-one-window-out | LOO valid regions per frame |
|---|---|---|---|
| 20:30Z (05:30 JST, dark) | (0, 0, 0), 5/5 | (0, 0, 0), 5/5 | 10, 10, 11, 11, 12 |
| 22:44Z (07:44 JST, day) | (0, 0, 0), 5/5 | **unmeasured**, 0/5 | 2, 3, 2, 3, 3 |
| 23:37Z (08:37 JST, day) | (0, 0, 0), 5/5 | (0, 0, 0), 4/5 | 4, 4, 2, 4, 4 |
| 13:30Z (22:30 JST, night) | (0, 0, 0), 5/5 | (0, 0, 0), 5/5 | 11, 12, 12, 10, 9 |
| 14:30Z (23:30 JST, night) | (0, 0, 0), 5/5 | (0, 0, 0), 5/5 | 12, 12, 10, 9, 12 |
| 15:30Z (00:30 JST, night) | (0, 0, 0), 5/5 | (0, 0, 0), 5/5 | 12, 11, 10, 11, 11 |

Transforms of each window's pictures (view-calibration.ts `translate`, `zoom`) against the all-window reference, in
window order: every 16, 32 and 64 px shift in all four directions measured exactly (±2, ±4, ±8 grid pixels on the
moved axis, 0 on the other, scale 0) in every window, except 64 px down of 23:37Z (2 of 5 frames measured:
unmeasured). Zoom 1.1×: 100 permille in the four dark windows, unmeasured in both daylight windows. Zoom 1.25×:
unmeasured in all six. Other cameras against Tokyo's reference: NYC `ZxCeWQ3Lcig` 20:40Z and Jackson Town Square
`3MUS7A8OTXo` 17:30Z, unmeasured (0 valid regions in every frame).

Read: where it measures, it measures the right thing exactly, and a 64 px re-aim (8 grid pixels) is outside any
tolerance a spec may pin. Every failure is "unmeasured", which does not match: conservative, as declared. The weak
case is **daylight, not night**: against a reference built mostly from dark frames (4 of 5), a daylight window keeps
only 2–4 distinct regions and one of the two failed outright; the edges stable across lighting are fewer than the
night ones that dominate the majority. Whether a reference built from a balanced set of lighting (and a mask without
the overlay) fixes that is for the calibration of slice 3a' to measure; nothing here was tuned. Large zooms are rejected as
unmeasured rather than measured (the scale steps recover 1.25× on synthetic scenes but not on these frames).

CPU: about 0.85 s per window (five frames, 7 scale steps × 12 regions × 625 shifts each), user + system, at load
average about 11, on top of the five decodes identity already does (the pictures are shared). That is roughly half of
identity's whole check including decodes; a cost to weigh against the verifier's budget in slice 4.

## 2026-12-04 — amendment to edge_alignment_v1 (review of slice 2b: FAIL), before any further real-capture measurement

The review of 0242227 failed the kind; this amendment states the new definition and is committed before the kind is
run on any real capture again (the probe above, under the old definition, is superseded and fixes nothing). The name
stays `edge_alignment_v1`: it has never been registered and no spec uses it. The reference blob's content changes
(sparse edges), so its tag becomes `parallax/view/edge_alignment_v1/reference/v2`; a v1 blob is refused by its tag.
The definition is the header of `src/edge-alignment.ts`. `sobel_orientation_v1` is untouched: `forEachEdge` gains a
floor parameter whose default is its MAGNITUDE_FLOOR, and its pinned features hash does not move.

### What the review found, and what changes

1. **False pass from a signed lower median** (6 regions at 0 and 6 at +8 → tx 0; the mirror → −8; frames
   [0, 0, 8, 8] → 0; likewise scale). The lower median picks the value nearer −∞, so it favours "unmoved" for moves in
   one direction only. **Change:** no median of signed values anywhere. A frame is a similarity model with a
   consensus; a window requires its measured frames to agree and reports the most extreme of them.
2. **Roll read as aligned** (1° → (0, 0, 0); 5° → (0, −1, 0) though the outer regions move ±7 grid pixels): the fit
   used only dx along rows and dy down columns. **Change:** the fit is a similarity model (tx, ty, scale, roll), whose
   cross terms are exactly a roll's signature; a roll is measured and a spec pins a tolerance on it.
3. **Saturated edge map** (75–82 % of grid pixels were edges at v1's floor 32, so rivals sat beside the peak; daylight
   windows kept 2–4 distinct regions against a mostly-dark reference). **Change:** aim has its own sparse edges:
   non-maximum suppression along the gradient and a per-frame rank floor (a fixed budget of the strongest ridges),
   which is lighting-normalised: a dark frame and a bright one keep the same number of edges.
4. **Aliasing** (a lattice of period 160×128 px shifted by one period measured (0, 0, 0): rivals were sought only
   inside ±12). **Change:** rivals are sought over a wide reach (one region: ±40 × ±30 grid pixels).
5. **Unmeasured frames dropped silently** (3 aligned + 2 unmeasured → pass). **Decision (lead):** kept, declared and
   reported (`measuredFrames`), with the agreement rule below; the residual limit is stated under Known limits.
6. **Untested scale-step tie-break.** **Change:** the step choice is its own function (`chooseScale`), pinned.

### The new definition

- **Edges of a picture** (`edgeMap`). The 160×90 grid, Sobel and bins of sobel_orientation_v1 (shared, not
  re-spelled), with the aim's own magnitude floor **AIM_MAGNITUDE_FLOOR = 10**: a flat area whose box means differ
  by rounding alone (at most 1 level) gives |gx|, |gy| ≤ 4, m ≤ 8, and m is always even, so 10 is the least m that
  rounding cannot produce. Then:
  - **Non-maximum suppression along the gradient, via the bin.** Bin 2k is the gradient direction k × 45°, neighbour
    step (1, 0), (1, 1), (0, 1), (−1, 1) for k = 0..3; an odd bin lies exactly between two of those directions and must
    pass both (an edge's ridge is a maximum across it in any direction not along it). A pixel is a ridge iff, for each
    of its steps s, m(p) > m(p − s) and m(p) ≥ m(p + s): of a two-pixel plateau (a step edge on a grid-pixel boundary)
    exactly one pixel survives, the same one in every frame.
  - **Rank floor.** **EDGE_BUDGET = 1738** = 1/8 of the 13 904 interior grid pixels. The cut-off is the 1738th largest
    ridge magnitude; every ridge at or above it is kept (all ties kept, so the rule is shift-equivariant: a raster-
    order tie-break would make which ridges survive depend on where they sit). A frame with fewer ridges keeps them
    all. Why 1/8: a region (1200 grid pixels) then holds 145 edges on average, at least 4 × MIN_PEAK, so a region at
    half the average density with half its edges matched still reaches MIN_PEAK; and a random coincidence at a wrong
    shift lands on a frame edge of an accepted bin with probability about 1/8 × 3/8 ≈ 4.7 %, so even the best of the
    ~5000 wrong shifts in the rival reach stays far below 3/4 of a genuine peak (same-picture peaks 96–187 against
    rivals 20–55 on the synthetic scene). The budget counts the whole interior, not "in-mask" pixels: the frame is
    deliberately not masked (after a re-aim scenery moves into masked cells and must be found there), and one edge
    function must serve reference frames and window frames alike; a masked overlay therefore spends at most its own
    area's share of the budget.
- **Reference:** unchanged rule (strict majority of the frames' edge maps at a pixel, commonest bin, lowest on a tie;
  masked cells never vote), now over sparse edge maps.
- **Match: exact position, bin ±1.** No ±1 px positional tolerance. Under NMS an edge is one pixel wide and its ridge is
  a function of the scene's position against the grid, so exact matching keeps the peak one shift wide. A tolerance
  would triple every edge's catchment (raising every rival with it) and flatten the peak into a plateau of equal
  counts, which the tie-break (smallest |dx| + |dy|) would resolve toward "unmoved": the unsafe direction. Ridge
  jitter costs peak height, not position: a half-grid-pixel (4 px) shift along one axis still matches 61–79 % of a
  region's edges exactly (43–59 % along both).
- **Scale steps:** unchanged (σ ∈ {−300, …, +300} permille, nearest pixel about the centre).
- **Regions and the alias guard.** 4 × 3 regions of 40 × 30. Counts of matched edges at every shift in
  [−ALIAS_X, ALIAS_X] × [−ALIAS_Y, ALIAS_Y] with **ALIAS_X = 40, ALIAS_Y = 30** (one region). The region's shift is the
  best count inside the fine search **SEARCH = 12** (tie-break unchanged); its **rival** is the best count anywhere in
  the wide reach at Chebyshev distance ≥ **RIVAL_DISTANCE = 3** from it (the peak's own spread is ridge jitter, 1, plus
  the residual zoom between steps, at most 50 ‰ × 20 px = 1). **Valid** iff peak ≥ **MIN_PEAK = 32** (32 grid pixels
  of thin edge line, 256 px at 720p) and 4 × rival ≤ 3 × peak. So a peak beyond the fine window that is as good as the
  chosen one (an alias of a repeating structure with any period up to a region's size, or a true re-aim of 13 to 40
  grid pixels whose real peak lies outside the search) voids the region rather than letting it measure the wrong
  shift. Exhaustive rather than coarse: with exact positional matching a coarse sampling would step over an alias
  peak, and the exhaustive count costs about 80 ms per frame on the dense synthetic scene.
- **Scale step of a frame** (`chooseScale`): the step with the most valid regions; ties to the smallest |σ|, then the
  smallest σ (unchanged, now pinned).
- **Fit of a frame** (`fitRegions`), at that step, over its valid regions. Model: a region whose unzoomed centre is
  P = (X, Y) (grid pixels from the grid's centre: X ∈ {−60, −20, 20, 60}, Y ∈ {−30, 0, 30}) shifts by
  (αX − βY + tx, βX + αY + ty); the frame shows the reference transformed by (1 + σ/1000 + α) I + β J plus (tx, ty).
  1. Fewer than **MIN_VALID_REGIONS = 4** valid regions: unmeasured.
  2. Every pair of valid regions (in region order) defines a model exactly; the pair whose model has the most valid
     regions within **INLIER = 1** grid pixel (Chebyshev, exact rational comparison) wins, the first pair on a tie.
  3. The least-squares model over that pair's agreeing regions (exact integers over a common denominator).
  4. **Consensus:** the valid regions within 1 grid pixel of that model. Measured iff they are a strict majority of the
     valid regions; otherwise unmeasured. Six regions at 0 and six at ±8 have no model that seven agree with:
     unmeasured, in both directions.
  5. Outputs, each rounded half away from zero (symmetric: −x gives −round(x)): tx, ty (grid pixels, +x right, +y
     down); scalePermille = σ + 1000α (the similarity's s·cos θ − 1: within 4 ‰ of s − 1 for rolls up to 5°);
     rollPermille = 1000 β / (1 + σ/1000 + α) = 1000 tan θ (about milliradians; + is clockwise on screen, y down).
- **Window** (`windowAim`): measured iff a strict majority of its frames (3 of 5) is measured **and** all measured
  frames agree: tx and ty each within **AGREE_SHIFT = 1** grid pixel of one another, scale and roll each within
  **AGREE_PERMILLE = 17** (1000 / 60: the change that moves the outermost region centres, 60 grid pixels from the
  centre, by one grid pixel, the same step as the shift's). Then each component is the measured frames' value of
  largest magnitude (the positive one on a tie): the window matches only if every measured frame would. Otherwise
  unmeasured, which does not match.
- **Match** (`aimMatches`): measured, |tx| ≤ maxShift, |ty| ≤ maxShift, |scale| ≤ maxScale, |roll| ≤ maxRoll.
- **What a spec may pin** (`checkAim`; refusals exit 78): maxShift 0..6 grid pixels and maxScale 0..150 ‰ (unchanged:
  the inner half of each search), **maxRoll 0..40 ‰** (about 2.3°: below half the largest roll the synthetic scene
  measures, 5° = tan 87 ‰; at 7° no frame is measured), and a reference with ≥ 4 regions of ≥ 32 edges.
- **Blob:** `parallax/view/edge_alignment_v1/reference/v2\n`, u8 160, u8 90, u8 8, then 14 400 bytes (0 or 1 + bin);
  the same single encoding and refusals as before.

### Synthetic evidence (before any real capture)

The 400-rectangle scene (1280×720), reference from that one picture (1749 edges, 96–187 per region): shifts of
±2, ±4, ±8, ±12 grid pixels, mixed (−12, 12) → exact, scale 0, roll 0, all 12 regions in consensus; shifts of 13, 16,
20, 25, 32, 40 grid pixels → unmeasured (their true peak is a rival); zoom 1.1× → 100 ‰, 1.15× → 144 ‰, 1.25× → 242 ‰;
roll 1°, 2°, 3°, 5° → 17, 34, 50, 74 ‰ (true tan: 17, 35, 52, 87), −2° → −33, −5° → −95; 7° and 10° → unmeasured;
±8 and ±20 level per-pixel noise → (0, 0, 0, 0); another scene, black, pixel noise, 8 and 16 px blocks → unmeasured;
the 160×128 px lattice, unshifted or shifted by one period in x, in x and y, or by half a period → unmeasured (every
region's rival equals its peak). About 80 ms of CPU per frame, at load.

### Known limits

- **A moved frame that is unmeasured rather than measured is not seen.** A window with three aligned frames and two
  unmeasured ones is measured as aligned, so a re-aim between sampled frames that leaves its two frames unmeasured (a
  re-aim beyond the search, or onto featureless view) passes. Accepted (lead): a re-aim mid-window that moves two
  frames measurably makes the frames disagree, and the window then fails.
- Rolls beyond about 5° and zooms beyond the scale steps' reach are unmeasured (fail), not measured.
- The rank budget is per frame, not per region: at night the budget goes to lit structure, so a dark region may hold
  too few edges to be valid; that costs availability (unmeasured), not correctness.
- A periodic scene, or one whose static structure repeats within a region's size, is unmeasured by construction.

### Addendum, written while implementing and still before any real-capture probe

Two additions to the definition above, both found by unit tests on synthetic pictures, and the synthetic figures they
move:

- **A ridge needs an interior pixel on both sides along each of its steps.** A border pixel has no gradient (its
  magnitude is 0), so without this a smooth gradient running into the border (a sky, a ramp) left a line of ridges
  along the first interior row or column: edges anchored to the frame, not to the scene, which would vote "unmoved".
- **A model whose scale 1 + σ/1000 + α is not positive is unmeasured** (it folds the picture onto a point or through
  it; no camera shows that). The fitted roll divides by that scale, so it must be positive; with shifts bounded by the
  search this does not arise from pictures, but the fit does not rely on that.
- Synthetic figures after these: the scene's reference has 1738 edges (97–188 per region; same-picture rivals 20–56);
  zoom 1.25× → 257 ‰ (step 300, 10 valid regions, all in consensus); roll 1°, 2°, 3°, 5° → 16, 34, 50, 76 ‰, −2° →
  −34, −5° → −79; every other figure above is unchanged. Mutations of the consensus rule, the rank floor, NMS (off,
  plateau, border, odd bins), the alias guard, the agreement rule, the window's extreme, the step tie-break, the
  rounding, the cross terms, the scale guard, maxRoll and the blob tag each fail at least one test.

### Probe of the amended kind (dev captures only)

Run once after 66dd269 and 8e5fe2a were committed, niced, on the same six Tokyo windows as the first probe (3 Dec
20:30Z, 22:44Z, 23:37Z `C@95+roll2`; 4 Dec 13:30Z, 14:30Z, 15:30Z `C@95+night`; no `heldout` path, refused by name),
five pictures each through `viewPictures` (decoder self-test passed), mask all cells. Nothing was changed afterwards.

- **Edge density:** 1738–1770 edges in every frame, day or dark (the budget plus ties): lighting-normalised as intended.
- **Leave one window out**, reference from (a) all five other windows ("mixed", 920–1031 edges) and (b) the other
  windows of the same lighting ("same": the other day window, or the other three dark ones; 1141–1468 edges). Window
  result, measured frames, valid/consensus regions per frame:

| window | (a) mixed | (b) same lighting |
|---|---|---|
| 20:30Z dark | (0, 0, 0, 0), 5/5, 9/9 each | (0, 0, 0, 0), 5/5, 10/10 each |
| 22:44Z day | **unmeasured**, 0/5, 2 valid each | (0, 0, 0, 0), 5/5, 7–9 in full consensus |
| 23:37Z day | **unmeasured**, 0/5, 2 valid each | (0, 0, 0, 0), 5/5, 7–8 in full consensus |
| 13:30Z dark | (0, 0, 0, 0), 5/5, 9–10 | (0, 0, 0, 0), 5/5, 9–10 |
| 14:30Z dark | (0, 0, 0, 0), 5/5, 9–10 | (0, 0, 0, 0), 5/5, 9–10 |
| 15:30Z dark | (0, 0, 0, 0), 5/5, 9 | (0, 0, 0, 0), 5/5, 9–10 |

  Every frame that measured, measured (0, 0, 0, 0) with every valid region in consensus.
- **Transforms on real frames**, each window against its same-lighting reference (b): shifts of 16, 32 and 64 px in
  all four directions → exactly (±2, ±4, ±8 on the moved axis, 0 elsewhere, scale 0, roll 0), 5/5 frames, in all six
  windows; zoom 1.1× → 100 ‰ in all six; zoom 1.25× → unmeasured in all six; roll 2° → 32–40 ‰ (tan 2° = 35), −2° →
  −34 to −39, all six measured; roll 5° → unmeasured in four, 95 and 97 ‰ (tan 87) in two dark windows. Against the
  all-window reference (mostly dark, 848 edges) the four dark windows give the same results and both day windows are
  unmeasured under every transform.
- **Other cameras** against Tokyo's all-window reference: NYC `ZxCeWQ3Lcig` 20:40Z and Jackson North Cache
  `YALaT1P39xs` 16:43Z → unmeasured, 0 valid regions in every frame. (NYC 22:48Z `C@95` was not read: the probe
  script could not read its older report format; not a kind failure.)
- **CPU:** 215–358 ms per window for the five frames' edge maps and fits (user + system, load average about 9), on top
  of the decodes identity already does; down from about 0.85 s for the dense first definition.

Read: the false passes the review found are gone on real frames too (every failure is "unmeasured", every
measurement is right), and a moved, zoomed (1.1×) or rolled (2°) view is measured exactly against a reference of its
own lighting. The day/night problem is not solved by sparse, lighting-normalised edges: against a mixed reference
(four of the five other windows dark) daylight keeps 2 valid regions and is unmeasured, which fails. The edges a dark frame keeps
(lit signs, windows, lamps) and those a day frame keeps (facades, road markings) barely overlap, so no single
majority reference serves both. That is the trigger the lead named for appearance-specific (day/night) references;
whether to take it is the lead's decision, not this slice's. 1.25× zoom and 5° roll are unmeasured on real frames
(fail safe), unlike the synthetic scene.

## 2026-12-04 — amendment to edge_alignment_v1: appearance-specific references, before any probe of them

The probe above met the lead's trigger: against a mixed reference, daylight keeps 2 valid regions and is unmeasured,
while against a reference of its own lighting every Tokyo window measures exactly. Lead decision: the reference holds
up to three appearances now. Written and committed before any code or probe of this change. The name stays
`edge_alignment_v1` (still unregistered); the blob tag becomes `reference/v3`.

### The definition change

- **Reference = K appearance maps, 1 ≤ K ≤ 3, in order.** Each map is exactly the old reference (the majority rule
  over one group of frames, masked). The kind does not know what an appearance is: it has K maps. `buildAimReference`
  takes the groups of frames (one group per appearance, each non-empty, 1..3 groups) and returns the K maps in the
  groups' order; how frames are grouped is calibration's rule (below).
- **Per window**, the five frames' edge maps are computed once and each frame is measured against every map. The
  window then uses **one** map (`chooseReference`): the one against which the most frames are measured; on a tie the
  one whose measured frames have the most consensus regions in total (the consensus of an unmeasured frame is a
  minority by definition and counts nothing); on a tie the lowest index. Every window rule (strict majority of
  measured frames, pairwise agreement, the extreme of each component, the tolerances) is then applied to that map's
  frames alone. Frames are never measured against one map and aggregated with frames measured against another.
- **K = 1 is exactly the single-reference kind of the amendment above** (same measurement, same window rule).
- **Blob:** `parallax/view/edge_alignment_v1/reference/v3\n`, u8 160, u8 90, u8 8, u8 K, then K × 14 400 bytes, each
  map as before (0 or 1 + bin, no edge on the border). Refused (exit 78): another tag (v2 included), other
  dimensions or bins, K outside 1..3, a missing or trailing byte, a value above 8, a border edge, and two identical
  maps (a duplicate is no second appearance; refusing it keeps one encoding per set of appearances). `checkAim`
  requires **every** map to hold at least 4 regions of at least 32 edges: a map that cannot measure would only cost
  CPU.

### Why best-of-K adds no false pass

The selection never looks at the measured values, only at how many frames measured and with how much consensus, so it
cannot prefer the map that makes a moved view look aligned. And every map is a map of the same static scene taken
from the reference pose: appearance changes which edges are present, not where they are. If the camera moved by d,
the scene's static edges stand at d against every map, so any frame measured against any map measures d (within the
1-pixel consensus), never 0. A pass therefore needs, against the chosen map, a strict majority of frames each with a
strict-majority consensus of regions on one similarity within tolerance; that a moved view could reach that against
some map but not another would need structure in that map that matches the moved view at the unmoved position — an
alias, which the rival reach voids, or something anchored to the frame rather than the scene, which the aim mask
removes. What K adds is at most K tries at that coincidence (a union bound: at most K × the single-map rate, K ≤ 3).
Tests pin it: a moved scene against two maps (the scene and another, in either order) measures the move and fails.

### Calibration's grouping (declared here; slice 3a' implements exactly this)

- A capture window's appearance is the **sun's elevation at the window's midpoint** (the midpoint of the capture's
  window span, UTC) at the camera's location: **day** > 0°, **twilight** −6°..0° (inclusive at both ends), **night**
  < −6°. Groups in the order day, twilight, night; an empty group is omitted, so K is the number of non-empty groups.
  The window's five frames go to its group.
- **Algorithm:** NOAA Global Monitoring Laboratory, "General Solar Position Calculations" (the Spencer Fourier series),
  in IEEE double precision: γ = 2π / N × (day-of-year − 1 + (UTC hour − 12) / 24) with N = 365 or 366; equation of
  time (minutes) = 229.18 × (0.000075 + 0.001868 cos γ − 0.032077 sin γ − 0.014615 cos 2γ − 0.040849 sin 2γ);
  declination δ = 0.006918 − 0.399912 cos γ + 0.070257 sin γ − 0.006758 cos 2γ + 0.000907 sin 2γ − 0.002697 cos 3γ +
  0.00148 sin 3γ (radians); true solar time (minutes) = UTC minutes of the day + equation of time + 4 × longitude
  (degrees east); hour angle h = true solar time / 4 − 180 (degrees); elevation = 90° − acos(sin φ sin δ + cos φ cos
  δ cos h) (geometric, no refraction). **Precision:** the series' declination error is about 0.035° and its equation
  of time error about half a minute (0.15° of hour angle), so elevation is good to about 0.2°. The report prints each
  window's elevation and flags any within 0.5° of a boundary; it is still grouped by the computed value.
- **Camera location** is fixed in the calibration manifest (decimal degrees, three places, about 100 m: elevation
  moves well under 0.01°). This probe uses Tokyo Kabukicho / Yasukuni-dori at 35.694 N, 139.703 E.
- The grouping only decides how a blob is built, and the blob is pinned by its sha256, so the last-ulp platform
  dependence of `Math.sin` cannot reach a verifier.

### Known limits added

- CPU grows with K: each frame is measured against every map (about K × the single-map cost; the edge maps and the
  decodes are shared).
- A window at an appearance no map covers (dusk, if no twilight window was calibrated) is measured against the
  nearest map's edges or not at all: unmeasured, which fails.

### Probe of the appearance references (dev captures only)

Run once after 306f995 (declaration) and 4f7abbd (code), niced, on the same six Tokyo windows; no `heldout` path
(refused by name); nothing was changed afterwards. Grouping as declared, at 35.694 N, 139.703 E; no window within 0.5°
of a boundary:

| window (midpoint) | sun | group |
|---|---|---|
| 3 Dec 20:30:30Z | −12.82° | night |
| 3 Dec 22:44:30Z | +11.18° | day |
| 3 Dec 23:37:30Z | +19.09° | day |
| 4 Dec 13:30:30Z, 14:30:30Z, 15:30:30Z | −71.01°, −76.46°, −71.37° | night |

No twilight window was captured, so the group is omitted and K = 2 (day, night).

- **Leave one window out**, reference grouped from the other five: every window measured (0, 0, 0, 0) with 5/5
  frames; the night windows chose the night map (5 frames measured against it, 0 against day), the day windows the
  day map (5 against it, 0 against night); 7–10 valid regions per frame, all in consensus. **The day windows' day map
  rests on a single sibling window** (five frames of the other day window): weak evidence, reported as such.
- **Transforms on real frames** (each window against its leave-one-out grouped reference): shifts of 16, 32 and 64 px
  in all four directions exact in all six windows (5/5 frames, the window's own appearance map chosen every time);
  zoom 1.1× → 100 ‰ in all six; zoom 1.25× unmeasured in all six; roll 2° → 32–40 ‰, −2° → −34 to −39, all six;
  roll 5° → unmeasured in four, 97 and 95 ‰ in two night windows; roll −5° unmeasured in all six. The same figures as
  against same-lighting references in the probe above: the selection picked the map of the window's own lighting.
- **Other cameras** against the grouped reference of all six: NYC 20:40Z, NYC 22:48Z `C@95` (read as its 12 segments
  overlapping the span, partial: the capture starts 1.3 s late; the earlier probe script mishandled that) and Jackson
  North Cache 16:43Z → unmeasured, 0 frames measured against either map, 0 valid regions.
- **CPU:** 419–533 ms per window with K = 2 (five edge maps once, ten frame measurements), user + system, load
  average about 10; roughly twice the single-map 215–358 ms, as declared.

## 2026-12-04 — amendment to edge_alignment_v1 (re-review of 0242227..e9b2898: PASS WITH FIXES), before the code

Three code fixes from the re-review, written and committed before the code. The name stays `edge_alignment_v1`
(still unregistered, no spec uses it); the blob is unchanged (`reference/v3`), and so is K = 1..3 with its map choice.
The re-review's other findings are calibration rules (slice 3a'), not changes to the kind.

- **Window: all frames but one must be measured (4 of 5), replacing "a strict majority (3 of 5)".** Every other window
  rule (one map, pairwise agreement, the extreme of each component, the tolerances) is unchanged. Why: under the strict
  majority, three aligned frames and two unmeasured ones measured as aligned (the limit accepted above). A camera that
  jumps mid-window by more than the search (a PTZ preset change, 160 px say) leaves exactly its later frames
  unmeasured, not disagreeing, so the jump hid in two unmeasured frames and the window passed. With at most one
  unmeasured frame, a move must hide in a single sampled frame (one segment of five) to go unseen. The rule is stated
  from the window's frame count, not as a literal 4; the measured frames must also still be a strict majority, which
  "all but one" implies for any window of three or more frames and which keeps a window of one or two frames from
  being measured from nothing or from half of it. The cost is availability: one more unmeasured frame (a dark or
  occluded segment) now makes the window unmeasured, which fails; calibration measures that cost. The "Known limits"
  entry above ("a moved frame that is unmeasured ... is not seen") narrows to one frame.
- **The inlier radius is pinned by a test.** INLIER = 1 is unchanged; no test failed when it was 2, so a region 2 grid
  pixels off the fitted model must now be shown not to count, and one 1 pixel off to count.
- **checkAim refuses a reference map with more than 2 × EDGE_BUDGET = 3476 edges** (configuration refusal, exit 78,
  like the other `checkAim` refusals). Why: the measurement's cost is linear in the reference edges (each one counts
  matches over the whole 81 × 61 rival reach at every scale step), and the edge count was uncapped: a 13 904-edge map
  costs about 6 s per window at K = 3. A map the reference rule builds stays within the bound: each of its edges is an
  edge in a strict majority of its group's frames, and a frame keeps about EDGE_BUDGET edges, so a group's map holds
  fewer than twice a frame's edges. A larger map was not built by that rule.

## 2026-12-04 — view calibration protocol, amended: identity and aim, after the split

The protocol above (7c24cdc, amended 943b17b) calibrated sobel_orientation_v1 alone. The view check is now two checks
(architecture §12, "View check split into identity and aim"): **identity** (`sobel_orientation_v1`) and **aim**
(`edge_alignment_v1`, with the appearance references of 306f995 and the window rule of cebb959). This amendment states
how both are calibrated from one manifest, with the slice-3a review's fixes (F1–F6) and the slice-2b' re-review's
calibration rules (M2, L1, the mid-window re-aim). It is committed before the amended tool exists and before any score
under it; the only real-capture numbers seen so far are those of the first provisional run (identity) and the
probes recorded above (aim, sanity only). Everything of the protocol above still applies unless changed here: rule 0
(held-out refusal, now also by resolved path), rule 1 (frames), rule 2 (positives), rule 3 (leave one window out for
identity), rule 4 (identity's mask rule), rule 6 (identity's threshold rule) and rule 7 (provisional and final).

### The manifest: both cameras, their metadata declared before scoring

- **One manifest, every target camera.** It names the decode spec, the status (`provisional` or `final`), the target
  cameras and the other-camera captures. Each target camera has: its name, video id, local zone and UTC offset (for the
  report), its **location** (decimal degrees, three places or better) and its **overlay rectangles**, then its
  positives. Target cameras: Tokyo Yasukuni-dori / Kabukicho `ErHJBXTmm2Q` at **35.694 N, 139.703 E**; Jackson Town
  Square `3MUS7A8OTXo` at **43.4799 N, 110.7624 W** (−110.7624).
- **Overlay rectangles** are the burned-in title, clock and weather overlays, set by looking at ONE dev frame per
  camera (the first frame of the first sampled segment) and written in grid pixels of the 160×90 grid (x, y, width,
  height; grid pixel (gx, gy) is pixels [gx·b, (gx+1)·b) × [gy·b, (gy+1)·b) of a 160b × 90b frame):
  - Tokyo, from 2026-12-03 22:43:55Z `C@95+roll2` sq 4612029: **(0, 0, 24, 20)**, the AccuWeather panel (place name
    歌舞伎町, clock, temperature, weather icon, humidity and wind, update time, "AccuWeather"): a translucent dark box at
    about 14–187 × 13–152 px of the 1280×720 frame.
  - Jackson, from 2026-12-04 17:29:55Z `C@95+dev` sq 9368: **(0, 0, 160, 5)**, the title bar "Jackson, Town Square -
    SeeJH.ai <date> <time>": a grey bar over the full width, rows 0–36 px.
    A 16×9 cell (10×10 grid pixels) is an **overlay cell** iff it shares at least one grid pixel with an overlay
    rectangle (Tokyo: cell columns 0–2 of rows 0–1, 6 cells; Jackson: all of row 0, 16 cells). Overlay cells are in
    neither check's mask.
- **Other cameras** are listed once and are required negatives of every target camera; each target camera's positives
  are, in addition, required negatives of every other target camera (no manifest entry: the tool derives them). An
  entry may say it is a target camera under another video id (`DoUOrTJbIu4`, Jackson Town Square's previous id):
  reported for that camera, required for the others.
- **The declared other-camera negatives (F2).** The tool refuses a manifest that does not list every one of these,
  with exactly the declared camera attribution: NYC `ZxCeWQ3Lcig` 2026-12-03T20:39:55.000Z `C@95+roll2`,
  2026-12-03T22:48:00.000Z `C@95`, 2026-12-03T23:37:00.000Z `A@232`; Boston `exkU6Rjn0vM` 2026-12-03T22:48:00.000Z
  `C@95`; Jackson North Cache `YALaT1P39xs` 2026-12-04T16:43:00.000Z `C@95+probe`; Jackson PTZ `B_waF26In9o`
  2026-12-04T16:43:00.000Z `C@95+probe`; the westframes files `1EiC9bvVGnk`, `AQMaw6OAeHY`, `CXYr04BWvmc`,
  `DoUOrTJbIu4` (Jackson Town Square), `GYEdeLtxz6c`, `YALaT1P39xs`, `dMufmNEwXRc`, `eSWxGOZLgCU`, `sTF-6_xinUU`. It
  also refuses a manifest whose target cameras are not exactly Tokyo `ErHJBXTmm2Q` and Jackson `3MUS7A8OTXo`.
- **The report embeds the manifest's bytes and their sha256 (F2)**, and each check's policy object (F5): its kind,
  its required and reported negative sets by name, and its pass rule in words. The transforms and synthetic pictures
  are fixed by the protocol (the tool's code), not by the manifest.
- **Held-out (F1).** Every input path is refused by name (rule 0) and then resolved (symlinks followed, `realpath`)
  and refused again if the resolved path has a component mentioning `heldout`; every file read (a capture's
  `report.json` and each segment, a loose `.ts`) goes through the same two refusals, before its bytes are read.
- **Blobs (F3).** `--write-blobs` is refused before anything is read unless the manifest's status is `final`; blobs
  are written only for a camera whose two checks both pass.

### Identity (`sobel_orientation_v1`)

- **Mask:** rule 4 as declared (automatic stability rule; cutoff the lower median of the stability of every edged
  cell, computed exactly as before), then the camera's overlay cells removed. The same for every leave-one-out mask.
  The minimum of 36 cells applies to the mask after removal.
- **Positives:** rule 3 unchanged: leave one window out across ALL positives of the camera, whatever their lighting.
- **Required negatives, NARROWED** (architecture §12: v1 is the identity check): other cameras (every listed one, and
  each target camera's positives against the other's reference), the horizontal mirror of every positive window, and
  the synthetic pictures of rule 5c (uniform grey 128, black, pixel noise, 8 px and 16 px blocks, 16 px checkerboard).
  **Reported, not required:** translations by 16, 32, 48 and 64 px (four directions each), zoom 1.1× and 1.25×, roll
  ±2° and ±5°. This narrowing was made **after seeing the first provisional result** (Tokyo's 64 px shift at 791
  against P 830); it is the user's decision of the split, recorded here as such: re-aim is now aim's to catch, and
  identity's threshold must no longer be bought by shifted views of its own camera.
- **Threshold rule:** unchanged (P − N ≥ 100 milli, threshold = floor((P + N) / 2); a final mask under 36 cells is
  insufficient).

### Aim (`edge_alignment_v1`)

- **Appearance groups:** each positive window goes to **day** (sun elevation > 0°), **twilight** (−6°..0°, inclusive at
  both ends) or **night** (< −6°), the elevation computed at the midpoint of the capture's window span (UTC) at the
  manifest's location, with the NOAA algorithm exactly as declared in the appearance-reference amendment (306f995).
  It is implemented in view-calibration.ts and tested against published sunrise, sunset, civil-twilight and
  solar-noon values for both locations (timeanddate.com, December 2026, minutes and 0.1° as published): the series
  is good to about 0.2° and a published minute is about 0.15° of elevation here, so the tests allow 0.3°. The report
  prints every window's elevation and flags any within 0.5° of a boundary; grouping still uses the computed value.
- **Aim mask:** every cell except the camera's overlay cells. **Reference:** `buildAimReference` over the groups in
  the order day, twilight, night, empty groups omitted (K = the non-empty groups).
- **Tolerances, fixed by the measurement's resolution, not by data:** maxShift = **2** grid pixels (twice the 1 grid
  pixel within which measured frames must agree), maxScale = **34** and maxRoll = **34** permille (twice the 17
  permille agreement step). Inside what a spec may pin (6, 150, 40).
- **Positives (leave one window out):** each window measured (the kind's `aim`, its own map selection) against the
  reference grouped from every OTHER positive window: its own group's map rebuilt without it; if its group then has
  no other window, the report says **no sibling** and the window is measured against the remaining maps. With a
  single positive window in all, there is no reference: refused (at least two positives, as before).
- **Required negatives**, every transform applied to every positive window's five pictures (luma plane, before the
  kind), each a window, each measured against the camera's final reference. A required negative **fails** (as it
  must) iff it is unmeasured or outside the tolerance in EVERY evaluation: against each map on its own (the kind with
  that single map as its reference) AND against the whole reference under the kind's own map selection (L1):
  - translation by 64 px in each of 4 directions; zoom 1.25×; roll +5° and −5°;
  - **re-aim mid-window:** pictures 1–3 unchanged and pictures 4–5 translated by 64 px, and likewise by 160 px, each
    in each of the 4 directions (8 windows per positive);
  - **overlay-preserving shift (M2):** each picture translated by 64 px in each of the 4 directions, then the
    camera's overlay rectangles (in pixels) copied back from the untransformed picture, unshifted;
  - other cameras (as for identity: every listed one, and the other target camera's positives).
    **Reported only:** translations by 16, 32 and 48 px (4 directions each), zoom 1.1×, roll +2° and −2°.
- **Transforms** stay integer: translate and zoom as in rule 5b; mirror left to right. **Roll** by θ about the
  picture's centre, clockwise on screen for θ > 0 (edge_alignment_v1's sign: + is clockwise), nearest pixel, vacated
  pixels repeating the nearest edge pixel (as translate): fixed-point constants c = round(65536 cos θ) and s =
  round(65536 sin θ), declared as integers (2°: 65496, 2287; 5°: 65287, 5712; −θ negates s); output pixel (x, y) with
  u = 2x + 1 − W, v = 2y + 1 − H takes source x = floor((c·u + s·v + 65536·W) / 131072), source y = floor((−s·u +
  c·v + 65536·H) / 131072), each clamped to the picture. The map of source indices is computed once per angle and
  size. It only builds negatives.

### Pass rules

- **Identity:** rule 6 as before.
- **Aim** passes for a camera iff the final reference is one the engine accepts (`checkAim` with the tolerances
  above), every required negative fails in every evaluation, AND every positive window (leave one out) is measured
  within the tolerance. The report gives the availability (the fraction of positive windows measured, and of their
  frames measured against the chosen map), every positive failure, and every required negative that does not fail,
  with the evaluation it passed in.
- If either check fails its rule for a camera, it is reported and calibration stops for that camera: nothing is tuned.

### Provisional and final

Rule 7 stands: final only after the last declared calibration capture exists (Jackson 2026-12-05T21:00Z, so the
final run is about Sat 5 Dec 21:10Z); runs before it are provisional, fix nothing, and write no blobs
(`--write-blobs` refused unless the manifest says `final`).

## 2026-12-04 — view calibration protocol, amended: the protocol as committed data, before any further score

The review of the amended tool (54c594a..ab141fb, PASS WITH FIXES) found that it did not enforce the protocol it
declared (HIGH): the target cameras' locations and overlay rectangles came from the operator's manifest, the positives
were whatever the manifest listed (a manifest could leave out a declared window and still be scored), and the declared
other-camera negatives were code constants matched against path names. This amendment makes the protocol's data one
committed file and records its sha256, before any further scored run. The one run under d310ea6 (provisional, at
ab141fb) is not re-judged: re-run under this amendment it must give the same scores. Everything of d310ea6 stands unless
changed here.

### The protocol file

`packages/engine/calibration/view-protocol.json` declares:

- **the spec**, by its hash (decodeSpec's): `d69b31465d76d6add3681e08de573545d72a1c725cc40a0b278ab421e733f8aa`;
- **the target cameras**: name, video id, zone and UTC offset, location and overlay rectangles (as in d310ea6), and
  **every positive window**, by its capture's window start and label. A positive is `always` (captured before this
  amendment: Tokyo 2026-12-03 20:29:55Z, 22:43:55Z, 23:36:55Z `C@95+roll2` and 2026-12-04 13:29:55Z, 14:29:55Z,
  15:29:55Z `C@95+night`; Jackson 2026-12-04 16:43:00Z `C@95+probe` and 17:29:55Z `C@95+dev`) or `final` (the `calib`
  captures declared in spikes/FINDINGS.md before capture, rounds 1 and 2: Tokyo 2026-12-04 21:30Z, 2026-12-05 01:00Z,
  04:00Z, 07:00Z, 08:30Z, 10:00Z; Jackson 2026-12-04 21:30Z, 23:30Z, 2026-12-05 00:30Z, 02:30Z, 05:30Z, 14:00Z,
  16:00Z, 18:30Z, 21:00Z; each `C@95+calib`, its capture window starting at the declared time). No held-out window is
  declared;
- **the other-camera negatives** with their camera attribution: exactly the list of d310ea6 (F2), `DoUOrTJbIu4` being
  the same camera as `3MUS7A8OTXo`;
- **each check's required and reported negatives**, by name: the sets of d310ea6, with the M2 negative renamed (below).
  The transforms, the synthetic pictures and each check's pass rule stay the tool's code.

### The binding

- This amendment records the file's sha256 on a line of its own in a fixed form (the last line below), and the tool
  reads it from here: no copy of the hash exists in code, so there is nothing to drift. A later amendment of the file
  records its new hash on a line of the same form; the last such line in this log governs. The tool refuses unless the
  file's sha256, the recorded one and the manifest's `protocol` are one and the same, and a test checks the committed
  file against the committed record, so a commit changing one without the other fails before any run.
- **The manifest shrinks** to `protocol` (the sha256), `status`, `spec` (the local path of the declared spec) and
  `windows`: each declared window's id (`<video> <window start> <capture label>`, or `<video>.ts` for a loose file) to
  its local path. The tool refuses a manifest that maps an undeclared window, leaves out a declared other-camera
  negative or an `always` positive, or, if `final`, any declared positive. A provisional manifest may map `final`
  positives that exist (rule 2: "plus any `calib` capture that exists at run time").
- **Every window is checked against its declaration** once read: its `report.json` video is the declared video id (a
  loose file: its name), and a declared capture is a directory of the declared label whose window starts at the
  declared start. Names, locations and overlays come only from the protocol file. The report embeds the protocol file
  and its sha256 as it embeds the manifest.
- Superseded in d310ea6: the manifest's target cameras and other-camera list ("One manifest, every target camera"), and
  the tool's own list of the declared negatives (now the file's).

### Hard links (F1, continued)

A file input with more than one hard link is refused with the held-out refusal before it is read: another of its names
may be inside a held-out capture, and no path says which. (A directory cannot be hard-linked.)

### M2: the overlay-mask shift

No synthetic in-mask patch. The negative "overlay-preserving shift" of d310ea6 (each picture shifted by 64 px in each
direction, the overlay rectangles copied back unshifted) is renamed **overlay-mask shift**, and what it verifies is
stated: that the declared overlay mask removes the burned-in overlays, the realistic source of static content in a
moved camera's picture. It is a required aim negative, as before. Static in-scene content attached to the camera and
covering a majority of the regions is out of scope (physically implausible for a fixed street camera). Consensus stays
a strict majority of the valid regions; nothing is tuned.

### A risk recorded, not changed: Tokyo's overlay margin

Tokyo's rectangle (0, 0, 24, 20) ends at grid row 20, which is also the lower boundary of cell row 1 (pixel row 160 of
the 720-px frame). The AccuWeather panel's lower edge is at about pixel row 152: 8 px (one grid pixel) of margin. A
panel that grows downwards by more than that (another line of text, another layout) reaches cells of row 2, which both
masks keep, and the overlay-mask shift does not see it, since it pastes back the declared rectangle only.

Recorded: `packages/engine/calibration/view-protocol.json` sha256 `9ef57c4f3b1666aa3d71b42300873e3adff431865ee5ef73651ad860ee05769e`.

## 2026-12-04 — view calibration protocol, amended: loose files pinned by content, before any further score

The re-review of the committed protocol (ab141fb..0cec0b1, PASS WITH FIXES) found that a loose negative
(`spikes/scratch/westframes/<video>.ts`) was identified only by its file name: nothing in a single segment's bytes says
which camera it shows, so another file of the same name would have been scored as the declared camera. This amendment
pins each loose file's content. Everything of "the protocol as committed data" stands unless changed here; the
provisional run under it (0cec0b1) is not re-judged: re-run under this amendment it must give the same scores.

- **Each loose negative declares its sha256** (of its bytes, as in spikes/scratch/westframes/ on 2026-12-04), and the
  tool refuses a loose file whose bytes have another. This is the only change to the protocol's data; its `about`
  names this amendment.
- **Capture directories are not pinned in the protocol.** A capture is self-describing: its `report.json`, written when
  it was fetched, names its video, label and window, and the tool already refuses a capture whose record is not its
  declaration. And the `final` positives are declared here before they are captured, so a pin of their segments could
  only be recorded by a further amendment after capture and before the final run; pinning only the captures that
  exist would be a second, partial mechanism beside the loose files' one.
- **The report lists every recorded sha256** of the protocol file, in this log's order (the last one binds), so a
  re-recorded protocol is visible in every report written under it.

Recorded: `packages/engine/calibration/view-protocol.json` sha256 `aa35d06c9dde0f71d1517aa3e30cedfa338044a96093e72bfeb079d218c601d6`.

## 2026-12-05 — view calibration protocol, amended: reads by rung and decode, not by spec, before any further score

The schema cut (slice 4 of the source-locator redesign) removes the stream id from the spec and gives the view two
checks, so the final spec of a camera cannot exist before its calibration (it pins the blobs calibration writes), and
the spec the protocol named (`d69b…`, a dev spec) is deleted by the cut. What calibration needs of a spec is only how to
read a window: the rung and the decode. This amendment declares exactly that, literally. Everything of the earlier
amendments stands unless changed here; no run under them is re-judged: re-run under this amendment, with the same
rung and decode, every score is the same.

- **The protocol file declares `read: {rung, decode}`** in place of `spec`: the rung and decode of `d69b…` (1280x720
  30 fps `avc1.4d401f`; ffmpeg 9.0, accurate rounding, bilinear chroma without full chroma interpolation, bt709 tv;
  bilinear resize; sampleEvery 3), validated by the spec schema's own rung and decode. Its `about` names this
  amendment.
- **The manifest names no spec** (`spec` is removed); the tool reads every window with the protocol's rung and decode.
- **The report carries `read`** (the protocol's) and the ffmpeg version that read the windows, and **for each camera
  whose two checks both pass, the spec-shaped `view`**: identity `{kind: sobel_orientation_v1, mask, reference,
  threshold}` and aim `{kind: edge_alignment_v1, reference, maxShift, maxScale, maxRoll}`, blobs by sha256 (the
  bytes `--write-blobs` writes), the tolerance the declared AIM_TOLERANCE; `null` for any other camera. A final spec
  is then built from a spec template and this view, and refused unless the template's rung and decode are the
  report's `read`.

Recorded: `packages/engine/calibration/view-protocol.json` sha256 `a73e6d29b04a05f7abf145ff924e6f4599d3f4f33715751d1019aae8172bd5db`.

## 2026-12-05 — the schema cut: the stream leaves the spec, the view is identity and aim, Reading v2

Slice 4 of the source-locator redesign (docs: slice-4-design). Engine 0.3.0.

- **The spec names no stream.** `source` is `{platform, rung}`; the stream is the feed's on-chain source locator,
  which a Round carries, so one spec serves a camera across stream rotations. The engine reads
  `parallax read --spec … --start … --source <platform>:<id>`; the verifier passes its round's source, read at read
  time. Spec schema stays 1 (the hash tag is unchanged); every earlier spec is unreadable by this schema.
- **The view is two checks, always both**: `view: {identity: sobel_orientation_v1 {mask, reference, threshold},
  aim: edge_alignment_v1 {reference, maxShift, maxScale, maxRoll}}`. No `none` view: a feed is registered only with a
  calibrated view. Aim's mask is baked into its reference blob; its tolerance ranges stay checkAim's (exit 78). Both
  run on the same five pictures (one decode), neither short-circuits the other (view.ts IdentityAndAim).
- **Reading v2** (tag `parallax/reading/v2\n`, schema 2): every reading carries `source`, the locator of the stream
  read; ok and view_mismatch carry `view: {identity: {kind, score, threshold}, aim: {kind, measured, tx, ty, scale,
  roll | -, maxShift, maxScale, maxRoll}}`. The decision is core's and derived, never stored: identity matches iff
  score ≥ threshold; aim matches iff measured and |tx|, |ty| ≤ maxShift, |scale| ≤ maxScale, |roll| ≤ maxRoll; the
  view matches iff both. ok requires a match, view_mismatch its absence. checkReading(reading, spec, source) also
  requires the reading's source to be the round's and its platform the spec's, and the identity threshold and the
  three aim tolerances to be the spec's. The engine's pins (model, ORT, ffmpeg series) are core's
  checkEngineIdentity, which Engine.assemble calls instead of fabricating a reading.
- **Dumps are keyed by the detection recipe** (core detectionRecipe: source platform and rung, window, decode, the
  detector without nms and contain), not by the whole spec: replay() accepts any spec of the dump's recipe, and
  checks the reading's value only under the very spec the dump's reading was made with; score.ts scores held-out
  windows only from dumps read under the scored spec. The six dev dumps were regenerated under their old specs with
  the new header (rows byte-identical, rowsSha256 pinned in golden.json); their headers name `d69b…`/`5908…` and
  engine 0.2.0 as provenance, and the cut changes no recipe, so they replay under the new specs unchanged.
- **Specs are built, not edited**: a spec is a template (calibration/spec-templates.json: tokyo-yasukuni, 640x320
  with greedy_iou_v2; tokyo-yasukuni-640x640, the greedy_iou_v1 comparator) plus its camera's view. Until the final
  calibration the tests run fixture specs (scripts/fixture-specs.ts → test/specs/, never specs/) whose view is built
  in-sample from the three dev windows by the protocol's rules (identity threshold by thresholdRule over the
  leave-one-window-out scores and the identity policy's required negatives that need no other capture); golden.json
  names them through a lock file. `d69b…` and `5908…` are deleted.

## 2026-12-05 — view calibration protocol: a known limit recorded (review of slice 4), not an amendment

Recorded before the final calibration run; the protocol file is unchanged (its recorded sha256 still binds) and no
rule changes.

- **Calibration and a deployed read can sample different segments of the same camera.** Rule 1 picks a window's five
  pictures from the capture's own span: for the 20 s `calib` captures (`C@95+calib`, 4 segments) and the 10 s
  Jackson probe (2), positions floor((2k + 1) × N / 10) of those few segments, repeats included
  (view-calibration-input.ts captureWindow over the capture's `report.json` span). A deployed read picks them from the
  spec's tracking range, 70 s (5 s preroll, 60 s window, 5 s postroll), so from many more segments spread over a
  longer stretch. Only the 70 s positives (`C@95+roll2`, `+night`, `+dev`) are sampled exactly as the engine samples
  their windows. A threshold or tolerance judged on a short capture's pictures is therefore judged on moments a
  deployed read of that window would not all pick.
- **Why it stands**: the thresholds carry margin (identity: pass only if P − N ≥ 100 milli, threshold the midpoint;
  aim: every positive measured within the declared tolerance), and the scenery the checks score is static over a
  minute. **The held-out view results measure the deployed path**: the held-out windows are read by the engine itself
  over the tracking range, so any effect of the shorter calibration spans shows there, reported per check (identity,
  aim), not here.

## 2026-12-05 — the scorer, amended before any held-out truth is unsealed: a direction-agnostic gate, windows over feeds, the protocol's minimums

Amends "the scorer, declared before any held-out truth is unsealed" (its **Matching** item) and the scoring input of
`scripts/score.ts`, as decided at the verification of b1e4584 (architecture §12). The tolerance (`matchMsOf`) and the
pass rule (`verdictOf`: every scored window within ±1, pooled misses + extras ≤ 2% of the hand-counted vehicles) are
unchanged. Written before the code, and before any blind count of a held-out window exists.

- **The gate is direction-agnostic.** A miss (a vehicle not counted) and an extra (a count of no vehicle) are the
  count's errors; a direction is a separate, non-gating claim. The declared matching paired per direction first and
  only then crossed directions over the leftovers, a greedy two-stage: a same-direction pair taken first can strand an
  event and a crossing that a cross-direction pairing would serve, turning a wrong direction into a miss and an extra,
  which gate. Example (tolerance 350 ms): events down 1.00 s and up 1.50 s, crossings up 0.70 s and down 1.30 s; the
  two-stage pairs the downs and leaves an extra and a miss, while both events have a crossing in reach. Now
  (`src/replay.ts compareToTruth`):
  - **direction matching** (reported): a maximum matching per direction (the interval matching already declared,
    each direction on its own);
  - **gate matching**: a maximum-cardinality matching of every counted event to every hand-counted crossing within
    the tolerance, regardless of direction, built by augmenting paths from the direction matching (augmenting never
    unpairs a paired event or crossing, and stops only at a maximum matching). Its unpaired events are the `extra`s
    and its unpaired crossings the `miss`es: they gate.
  - **wrong directions** (reported, not gating): the events the gate matching pairs and the direction matching does
    not, |gate| − |direction| of them, at the event's time and direction: the pairs no same-direction matching gives.
- **Windows over feeds** (`score.ts --manifest <file>`). The manifest names the specs lock (`lock`, repository-relative)
  and the scored windows, each `{name, feed, start, reading, dump, truth}` (paths relative to the manifest). The lock
  is verified as the repository test verifies it (`verifyLock`: every spec rebuilds from its template and view).
  **A window's spec is its feed's spec in the lock**, never a path: the feeds are pinned in `score.ts`
  (`tokyo-yasukuni`, `jackson-town-square`, the primary templates; the 640x640 template is a comparison, not a feed).
  The comparator is greedy_iou_v1 with each window's own spec's iouMin and maxAgeSamples. Per window, before any
  scoring, refused unless:
  - **the reading** (the Reading the engine produced for the window, written by `dump-detections.ts --reading`) is of
    the window's start and passes `checkReading` against the feed's spec and its own source;
  - **a feed failure** (`missing_segments`, `feed_down`) has no dump: the window is excluded and reported (architecture
    §12: feed failures still exclude); every other window has a dump;
  - **the dump** was made under that very spec (`header.reading.spec`), of the reading's source, start, first segment
    PDT and evidence root; by this engine version (`header.engine.version` = ENGINE_VERSION, 0.3.0 today) running the
    spec's pins (core `checkEngineIdentity`); with the spec's fps and sampleEvery and the first sampled frame the PDT
    rule gives (`decode.ts firstSampled(firstPdtMs, fps, sampleEvery)`); for an ok reading, the reading's value.
- **The view is reported, never an exclusion** (architecture §12, "held-out scoring separates the claims"). The count
  is scored on every window with footage, ok or view_mismatch; each window's identity (score against threshold) and
  aim (measured shift, scale and roll against the tolerances, or unmeasured) are printed with their match, and the
  totals of each, as their own result. For this, **`dump-detections.ts` dumps a view_mismatch window too**: it counts
  it with the engine's own detection and metric (`Engine.count`, the code a read runs after a matching view), so the
  dump's `reading.value` is the count its rows give under its spec, which for an ok reading is the reading's value.
- **The protocol's minimums** (architecture §12): at least **6 scored windows** and **250 hand-counted vehicles**.
  Below either, the verdict and the outcome are still computed and printed, **marked `underpowered`**: an
  underpowered pass is no accuracy claim.
- **Known limits, documented, not changed:**
  - **A count late by a dwell in the band.** The tolerance covers the timing of join-timed counts, not a vehicle whose
    anchor dwells inside the band (±0.6% of frame height) for more than a sample (a vehicle stopping on the line at a
    red light): it is counted when it leaves the band, late by the dwell. If that exceeds the tolerance, one correctly
    counted vehicle scores as a miss and an extra (both gate), or its count falls in the next window. The hand count
    times the vehicle by its anchor row, so the scorer cannot tell; such pairs are listed and read off the frames when
    reporting, never re-matched.
  - **Probe E: a phantom opposite-direction count at birth** (a cost of the side-ambiguity rule, review of 1c47a20).
    A leader first detected already below the band (its own crossing unseen, never counted) is followed by a car
    moving the same way, first detected above the band with its box largely inside the leader's: it joins the leader's
    vehicle (`opposite_side`) and counts at once, in the direction from the leader's side to its own, which is
    upward, at its birth; its own downward crossing is then silent. greedy_iou_v1 counts the follower down when it
    crosses. Scored: a wrong direction if the birth is within the tolerance of the follower's crossing, else an extra
    and a miss. Pinned in test/tracker-v2.test.ts.
- **The count census loses `unchanged`.** A count requires the counting track's last known side to differ from its
  new side, and a track's own side, once known, is its last known side; so a count "by a track whose own last side
  equals the counting side" cannot happen, and its check (always 0) proved nothing. The census is `crossed` and
  `inherited`.
- **Outcome on dev (recorded after the code, in-sample):** the six dev dumps under both trackers give exactly the runs
  and errors golden.json already pins (scripts/golden.ts leaves it unchanged): no dev pairing differs between the
  two-stage and the amended matching.

## 2026-12-05 — Jackson Town Square geometry, from its dev window only

`3MUS7A8OTXo` (1280x720, `avc1.4d401f`, 30 fps: the protocol's rung, so the template shares the protocol's `read`
and every other field of `tokyo-yasukuni`: detector, tracker, band, window, decode). Chosen by looking at frames of the
dev window (2026-12-04 17:29:55Z `C@95+dev`) and the 16:43Z probe, and at a motion map of the dev window (per-pixel
fraction of 5 fps frames differing from the median by more than 30 grey levels); no detector, engine output or count
of any Jackson window was seen. Template `jackson-town-square` in calibration/spec-templates.json.

- **The scene.** The camera looks up the street that runs past the square's east side (the antler arch on the left):
  it recedes diagonally from the intersection at the bottom right to a vanishing point near (870, 290) px, lanes
  running about 41° below the horizontal. The road along the bottom edge is cut off by the frame (only roofs of its
  near lanes are seen) and is not counted. Approaching (southbound) traffic uses two lanes, the left one next to the
  signal pole and the right one beyond a lane line from (1020, 442) to (1150, 555) px; it queues at a red light with
  the front of the first vehicle at about y 532–545 px. Departing (northbound) traffic enters mostly from the right
  frame edge (turning in) or from the bottom right. A traffic-signal pole leans across the lower middle of the frame
  from (925, 447) px to the bottom edge at about x 1080–1110 px, with two signal heads at (955–985, 430–480) and
  (1015–1055, 480–570) px; angled parking lines the street's right side above y ≈ 460 px.
- **Counting line** `[8400, 8540, 9990, 8330]` (1e-4 frame units): from (1075, 615) px, just right of the signal pole,
  to (1279, 600) px at the right frame edge, across both approach lanes, between where the queue stops and the
  intersection, through the crosswalk (about 70 px beyond the first queued vehicle in either lane), so a vehicle stopped
  at the light is never in the band; clear of the pole, the signal heads, the parked cars and the overlay (rows 0–36
  px). Oriented so that side +1 is the side toward the camera: **dir +1 = approaching (southbound, down the image), −1 =
  departing**, as Tokyo's +1 is toward the camera. A first candidate, `[8400, 8540, 9990, 7640]` (to (1279, 550) px,
  closer to perpendicular to the lanes), was dropped before any count, when its slit-scan (scripts/slitscan.ts, nothing
  drawn) showed departing vehicles turning in from the right frame edge brushing its right end at y 510–560 px, clipped
  by the edge: whether such a vehicle's anchor crossed the segment would have depended on a few pixels of a clipped box.
  At y 600 px the right end is below every such entry (their bottoms are at y 510–560 px).
- **ROI** `[6500, 5556, 10000, 10000]`: x 832–1280, y 400–720 px (448×320), so the 640×320 input sees it at scale 1.0
  (native pixels), with every approaching vehicle in view from the queue onward.
- **What is not counted, by the geometry** (the same for the hand count, which counts anchors crossing the segment):
  vehicles turning right from the left approach lane that pass left of the line's start (under the pole), traffic on
  the cut-off road along the bottom, and departing vehicles that turn in from the right frame edge (they enter above
  the line). A departing vehicle counts only if its anchor crosses the segment in view (one coming up from the bottom
  right).
- **Risk recorded**: the line's right end is at the frame edge, where a box is clipped (its anchor x moves with the
  clipping); a vehicle crossing there may count or not by a few pixels, and the hand count adjudicates such cases on
  frames.

### The dev window's blind hand count (committed before any engine run on it)

By HANDCOUNT.md on the slit-scans of the committed line (no detector, dump, reading or count of the window existed
or was seen): **5 vehicles, all approaching (+1)**, the queue leaving on one green (anchor rows at 2.00, 3.54, 5.14,
7.80 and 11.07 s); nothing crosses the line from 12 s to 60 s (the light is red for the approach; departing vehicles
turn in from the right edge above the line). One edge adjudication: the van crossing at the right frame edge, counted.
Truth file `packages/engine/handcounts/jackson-dev-2026-12-04T1730Z.json`, sha256
`16a308a22d2b05d9ac61917d5c1c051e066f45a31b4f9139301dbb13193dc765`. Dev data, in-sample: it chose nothing (the
geometry was fixed before it) and is no accuracy claim.

### The dev window against the engine (in-sample, recorded after the run; dev data, not an accuracy claim)

After the truth commit (6b898f3), one read of the window with dump-detections.ts under the Jackson fixture spec
`20dbab9b…` (engine 0.3.0, 640x320; dump gzip sha256 `15f6b1653d280d0dc782d061dd4a5d535cbba70b400844a985eadd3d328abd9f`,
not committed), scored by `score.ts` with the test fixture lock:

- **Reading ok**, view matches (identity 946 vs threshold 797; aim measured, tx ty scale roll all 0).
- **Count 5 (5 down / 0 up) against the hand count's 5 (5/0)**, under both trackers (no joins). Four vehicles pair
  within 143, 26, 128 and 73 ms. The fifth, the van, is counted at 2.54 s and hand-timed at 3.54 s: 1.0 s apart,
  beyond the 534 ms tolerance, so it scores as an extra and a miss (pooled 2/5; underpowered: 1 window, 5 vehicles).
- **Why the van differs:** it crossed from the right lane while the SUV leaving the left lane ahead of it hid its
  lower front; the hand count timed it by its lowest *visible* point, its rear wheel at the frame edge (frame 393),
  while the detector's box, bottom at y 598–615 px over frames 359–371, puts its front on the line at about frame 362.
  The truth is not revised (HANDCOUNT.md). It is not a geometry mistake (the line crosses the approach lanes where the
  queue leaves, as intended), so the geometry is not adjusted. It does show a gap in the procedure: the anchor of a
  vehicle whose lowest edge is occluded is not defined by "its lowest point in the image"; left for the lead to settle
  before any held-out count.
- The window's traffic across this line is light (one green phase of the approach; nothing from 12 s to 60 s), so this
  window checks the geometry and the pipeline end to end, not the tracker.

## 2026-12-06 — the hand-count procedure, amended before any held-out count: hidden anchors

Settles the gap the Jackson dev window showed (above): the van whose lower front the SUV ahead hid was hand-timed by
its lowest *visible* point, 1.0 s after the detector put its front on the line. Decided by the user on 6 Dec, before
any held-out window was counted, decoded or listed; no held-out output exists to have informed it.

- **The anchor is physical:** the bottom edge of the whole vehicle, hidden parts included, not the lowest point that
  can be seen. The truth stays independent of what the detector does with an occluded vehicle.
- **A hidden anchor is estimated from motion** (HANDCOUNT.md, "hidden anchors"): the anchor's signed distance to the
  line is read in the nearest frames where the lowest edge is visible (one on each side of the hidden stretch, else the
  two nearest on one side, all within 1 s of it) and taken as linear in the frame number; the row is where it reaches 0.
  The truth file records the vehicle with `"anchor": "estimated"` and the frames and distances in an adjudication.
- **When no such frames exist** the vehicle is recorded with a best estimate as `"anchor": "unplaced"`. It still
  counts, its window is still scored and never dropped (dropping occluded windows would bias the held-out set toward
  light traffic and cost windows the protocol's minimums need), and `score.ts` reports the estimated and unplaced
  vehicles of each window beside the score.
- **Rejected:** "the first visible part to touch the line" (it is the lowest visible point again for a vehicle moving
  down the image, so it repeats the van's error), and refusing a window with an occluded crossing (above).
- **Schema:** `HandCount` vehicles gain `anchor` (`seen` | `estimated` | `unplaced`), defaulting to `seen` so a truth
  file written before it, such as the dev window's (sha256 `16a308a2…`, unchanged), parses with its times unchanged.
  The dev truth is not revised: under this amendment its van would be `estimated`, and that is recorded here, not
  corrected there. The scorer's matching, tolerance, gate and minimums are unchanged.

### Amendments after review, 2026-12-06, still before any held-out count

An adversarial review of the procedure above found its hidden-anchor rule and its anchor row open to more than one
reading. Settled by the lead on 6 Dec, before any held-out window was counted, decoded or listed (HANDCOUNT.md, as
amended in the same commit):

- **Hidden anchors are fitted, not drawn through two frames.** The anchor's signed distance to the line is measured on
  every frame within 1 s of the hidden stretch, on both sides, in which the lowest edge is visible, and fitted by
  ordinary least squares as linear in the frame number; the row is where the fit reaches 0, rounded to the nearest
  frame (a half to the later). Two frames, possibly adjacent, let one pixel of measurement move the row by many frames.
  The adjudication lists every frame used, its distance, the fit and the row. **Unplaced**, exactly: fewer than two
  frames used; or all on one side with the first and last less than 0.3 s apart; or a fit not moving towards the line
  (slope ≥ 0).
- **Frames are mandatory by rule** whenever a blob touches or merges with another blob, or touches the slit's end at
  the frame edge: there the slit shows the occluder, so the counter's own doubt cannot be the trigger.
- **The frame edge is not an occluder** (the lead's decision). A vehicle clipped by the image edge is measured on its
  in-frame part (its in-frame box's bottom edge and horizontal centre): nothing beyond the image exists for the counter
  or for the engine, whose detector boxes the in-frame part too. "Hidden parts included" applies to occlusion by things
  inside the image. Jackson's line ends at the right frame edge (x 1279 px), so this decides every crossing there.
- **The anchor row is always read on frames**: the bottom edge at the vehicle's horizontal centre on the line, never the
  blob's first or last row, which on a slanted line is a corner, 2–4 frames early (the dev count already read its rows
  this way, as its adjudications say). The slit-scan finds the vehicles; frames (every third across each blob, then
  every frame at the crossing) fix the row.
- **The truth file is versioned** instead of defaulting a missing anchor to `seen`: a file under the amended procedure
  carries `"version": 2` and every vehicle a required `anchor`; a file without `version` is the legacy v1 schema, which
  allows no `anchor` field and reads as all `seen`. A v2 file cannot then pass as v1 by leaving its anchors out. The
  dev truth file (sha256 `16a308a2…`) is v1 and parses unchanged.
- **One frame clock.** The hand count's frame times, the slit-scan's rows and the engine's crossing times are one
  function (`src/frame-clock.ts`), so the truth and the count cannot drift apart by a rounding or an offset; the dev
  truth file's times (2003, 3537, 5137, 7803 and 11070 ms) are pinned.

## 2026-12-06 — the scorer, amended: the held-out set pinned, capture failures excluded and reported

Amends "the scorer, amended before any held-out truth is unsealed" (2026-12-05) after an adversarial review of
`scripts/score.ts`: it scored whatever windows, truth files and lock its manifest named, so the held-out set could be
narrowed, widened or re-pointed after the fact, and a window whose capture could not be read had no representation
but omission. Written before any held-out window was counted, decoded or listed.

- **The held-out set is a committed declaration**, `packages/engine/handcounts/held-out.json` (`src/scoring.ts
  HeldOutDeclaration`, zod-validated, at a fixed path, never a `score.ts` argument). It lists the nine held-out
  windows by feed and start: tokyo-yasukuni 2026-12-04 11:00, 12:00, 14:00, 15:00 and 2026-12-07 09:00, 10:00, 11:00
  UTC; jackson-town-square 2026-12-04 19:00 and 20:00 UTC. Each window has a `truthSha256` slot, filled in the one
  commit that adds the held-out truth files, or instead a `captureFailed` reason for a window whose capture failed
  outright (no footage, so no truth); the declaration has one `lock` slot (path and sha256 of the lock file's bytes),
  filled at the freeze. All are empty (null) now. A path containing `heldout` is avoided on purpose: refuseHeldOut
  refuses such paths by name, and the declaration is metadata, not a capture.
- **The pins** (`heldOutPins`). A window is identified by its feed and start instant (two spellings of one instant are
  one window; a manifest lists a window once). If any manifest window is a declared held-out window, `score.ts` refuses
  unless the manifest lists exactly the declared set (no dev window beside it, none left out), its lock is the declared
  one (path and sha256), every truth file's sha256 equals the declared one, and a window is listed as a failed capture
  iff the declaration records it so. An unfilled slot is a refusal: nothing held-out is scored before the truths and
  the lock are recorded. A manifest of dev windows only (the Jackson dev window with `test/specs/lock.json`) matches no
  declared window and is scored without the pins, as before.
- **A capture failure is an exclusion, never an omission.** Two kinds, one treatment: excluded, reported by name and
  reason, and counted against the protocol's minimums (only scored windows count towards them; `score.ts` prints the
  excluded count beside them).
  - *The capture exists but cannot provide the window* (DirectorySource's `CaptureIncomplete`: no readable index, a
    segment missing or not the segment). That says nothing about the feed, so it never becomes a Reading (a
    `missing_segments` Reading would be a false statement about the feed). Instead `dump-detections.ts`, the tool that
    tried the read, writes an unread-capture record (`UnreadCapture`: the source, the window start and the
    CaptureIncomplete message) in the reading's place, no dump, and exits 66 as the CLI does. The manifest names it as
    the window's `reading`; `score.ts` checks its start and the truth's video and excludes the window. Its truth file,
    counted from the same capture through the slit-scan, is still pinned by hash.
  - *The capture failed outright* (nothing on disk to read or count). The window is listed in the manifest as
    `{"name", "feed", "start", "capture": "failed"}`, which is accepted only for a held-out window whose declaration
    entry records `captureFailed`: the failure is committed with the truths, before any score, never asserted by the
    manifest alone. A dev manifest cannot list one.
- **Refactored for test, unchanged in substance:** every per-window check of `score.ts` (feed and start, video, first
  PDT and fps, vehicles inside the window, reading against its spec, dump against its reading) is `src/scoring.ts
  admitWindow`, and each is pinned by a test that fails when the check is removed.
- **Wrong directions are the gate's own pairs across directions** (amends the 2026-12-05 **wrong directions** item;
  reporting only: misses, extras, the gate and the pass rule are unchanged). The 2026-12-05 rule listed the events the
  gate matching pairs and the direction matching does not, |gate| − |direction| of them; after augmentation those can
  be events the gate re-paired within their own direction, while the event it actually paired across directions went
  unreported (events down 1.00 s and 1.20 s, crossings up 0.70 s and down 1.10 s: the 1.20 s event was listed, the
  pair across directions is 1.00 s's). Now the gate matching is the maximum matching that pairs **as few events across
  directions as any maximum matching can** (cheapest augmenting paths from the direction matching, a pair across
  directions costing 1: `src/replay.ts augmentToMaximum`), and the wrong directions are exactly its pairs across
  directions, at the event's time and direction. Their number is at least |gate| − |direction| and can exceed it when
  every maximum matching needs more: in the 2026-12-05 example (events down 1.00 s and up 1.50 s, crossings up 0.70 s
  and down 1.30 s, tolerance 350 ms) the only maximum matching pairs both events across directions, so both are wrong
  directions where the old count said one. On the six dev dumps under both trackers nothing changes (golden.json's
  pinned errors stand).

## 2026-12-06 — re-check of the held-out pins (PASS WITH FIXES), its fixes

- A held-out window with a committed hand count is never excluded by the outcome its manifest names (an unread
  capture, a `missing_segments` or `feed_down` reading): it was hand-counted from slit-scans of its whole capture, every
  segment validated as the engine validates it, so such an outcome is false. The only held-out exclusion left is a
  capture the declaration records as failed (no hand count exists for it). score.ts prints the declaration's sha256.
- A held-out hand count must be version 2: a version 1 file would report every anchor as seen.
- The wrong-direction property test drew nearly all instances from one direction (a float LCG lost its low bits);
  now Park–Miller, with a check that the instances mix directions, and the re-check's counterexample as a fixed test.
- An estimated row is ceil(−a / b), the first frame at or past the line, as a seen row is; a frame that shows the
  lowest edge decides over the fit.

## 2026-12-06 — view calibration protocol, amended after the provisional run of 6 Dec (results seen)

Decided by the user on 6 Dec after the provisional run over every declared window
(spikes/calibration-provisional/calib-provisional.md): Tokyo identity pass (P 838, N 733), aim fail (daylight positives
08:36, 10:00 and 13:00 JST unmeasured); Jackson identity insufficient (P 214, from one obstructed window; N 775, the
synthetic 8 px blocks), aim fail (the same window unmeasured). **Made with those results seen**, and recorded as such.
Everything of the earlier amendments stands unless changed here; before the final run.

- **Operating group.** A feed operates only in the appearance group its count accuracy is measured in: the group of
  its declared held-out windows (handcounts/held-out.json). Declared per target in the protocol file (`operating`):
  Tokyo `ErHJBXTmm2Q` **night**, Jackson `3MUS7A8OTXo` **day**. The tool refuses unless every held-out window of the
  feed (its camera by calibration/spec-templates.json) is in that group, by the protocol's sun function at the
  midpoint of its 60 s window, with that window wholly within the operating hours (below), and every target camera has
  one: from the declaration's times only, no held-out capture is read (`checkHeldOutGroups`). Tokyo's seven windows
  are night, Jackson's two day.
- **Operating hours**, computed by the tool, never typed (`operatingOf`): UTC hour h operates iff the sun at the
  camera's location is in its operating group throughout the footage of any window starting in hour h, h:00 − preroll
  through (h + 1):00 + length + postroll (its spec templates' window: 5 s, 60 s, 5 s), sampled every minute and at the
  last instant, on every day of the service, 2026-12-03 through 2026-12-15 inclusive (`service` in the protocol file). The report gives the hours and the admin
  manifest's `hours` string, the on-chain mask in hex (bit h: windows starting in hour h): Tokyo UTC 8–20, `0x1fff00`;
  Jackson UTC 15–22, `0x7f8000`. Tokyo's 08:00 is −6.46° on its worst day, flagged near a boundary and kept.
- **Positives** (the threshold, the references, the maps) are the declared positives whose
  window lies wholly within the operating hours and that are not declared obstructed. A declared positive outside the
  hours is still read, scored against the final calibration and reported in its own table, and is in no reference,
  map, P or availability. Tokyo: positives 3 Dec 20:30Z, 4 Dec 13:30, 14:30, 15:30Z, 5 Dec 08:30, 10:00Z; outside
  3 Dec 22:44, 23:37Z, 4 Dec 21:30Z, 5 Dec 01:00, 04:00, 07:00Z. Jackson: positives 4 Dec 16:43, 17:30, 21:30Z,
  5 Dec 16:00, 21:00Z; outside 4 Dec 23:30Z, 5 Dec 00:30, 02:30, 05:30, 14:00Z.
- **Obstructed windows.** A window is obstructed iff the roadway at the feed's counting line is not visible in its
  sampled pictures, so a hand counter could not count it; judged by a person on a frame, before the final run. The
  protocol file declares each with its criterion, what was seen, who judged it and its evidence (a committed frame,
  pinned by sha256; the tool refuses other bytes). Exactly one: `3MUS7A8OTXo 2026-12-05T18:30:00.000Z C@95+calib`, snow
  or condensation on the lens, judged by the lead on 6 Dec on a contact sheet of every positive (every other positive
  judged clear); evidence calibration/evidence/3MUS7A8OTXo-2026-12-05T1830Z-calib.jpg. An obstructed window is a
  **required negative** of its own camera for both identity and aim (`obstructed windows` in both policies; kind
  `obstructed`): the checks must reject it.
- **Unchanged:** P (the least leave-one-out positive), N (the greatest required negative), the 100 margin, the mask
  rule, aim's tolerances, every other negative (camera, transform and synthetic: the transforms are of every declared
  positive, in the hours or not, obstructed or not; each target's declared positives stay required negatives of the
  other), the read rung and decode, final and provisional.
- **Held-out consequence, declared now.** A feed whose camera gets no view in the final calibration is not shipped: its
  held-out windows are excluded and reported as "feed not shipped (no view)", never counted. The held-out declaration
  gains `unshipped` ({feed, why}), filled at the freeze with the lock (null now; scoring held-out windows is refused
  until it is); a manifest lists such a window as `{"name", "feed", "start", "shipped": false}`, accepted only for a
  feed the declaration records, with no spec, reading or truth (src/scoring.ts heldOutPins, admitWindow). The minimums
  (6 windows, 250 vehicles) count only scored windows, as before. build-specs builds only the templates whose camera
  has a view; the lock records the others as `unshipped` ({name, camera}), which verifyLock re-derives from the pinned
  final report (a camera absent from it, or no camera with a view, is refused). score.ts verifies the lock first, and
  heldOutPins refuses unless the declaration's unshipped feeds are exactly the lock's unbuilt templates that are feeds.
- **Prediction, committed before the final run.** Tokyo passes identity and aim under its night hours. Jackson stays
  identity-insufficient: its synthetic 8 px blocks negative (about 775) is within 100 of its best positives (about
  847–861), whatever positives are excluded. If so, Jackson ships no view and is not deployed.
- **Review (6769873..db2269c, PASS WITH FIXES), its fixes, the protocol file unchanged:** a camera without a view no
  longer stops the build (the lock's `unshipped`, above); the transforms are of every declared positive again; the
  hours cover each window's footage, preroll to postroll, from its templates (they do not change); a held-out window
  must also lie within the hours; the engine's tests no longer import operators/admin.

Recorded: `packages/engine/calibration/view-protocol.json` sha256 `65c57eba331358f6b8cac2e80a18cf1685f4de331dfc64ea0fa635ca07a70c11`.

## 2026-12-06 — the final view calibration and the freeze

One final run (lane A f710ae3, protocol 65c57eba…, manifest status final, run once; report committed as
calibration/view-calibration-report.json, sha256 301ad1e3…). As predicted before the run:

- **Tokyo `ErHJBXTmm2Q` (night, `0x1fff00`, UTC 8–20):** identity P 853 / N 703, margin 150, pass (threshold 778);
  aim 6/6 windows, 30/30 frames, pass. Built: tokyo-yasukuni `4937f0cc…`, tokyo-yasukuni-640x640 `73fb1b65…`.
- **Jackson `3MUS7A8OTXo` (day, `0x7f8000`):** identity insufficient (P 856 / N 763, margin 93 < 100); aim pass.
  No view, so jackson-town-square is not built and the lock lists it as unshipped. Its two held-out windows are
  excluded as "feed not shipped", never counted (held-out.json `unshipped`).
- held-out.json pins the lock (calibration/specs.lock.json, sha256 9bc7645a…).

## 2026-12-06 — the frame time base (engine 0.4.0)

- **Measured.** YouTube occasionally lists one segment that is not 5 s (EXTINF 0.133333, 2.066666, 5.066666, 5.133333:
  4, 62, 152, 154 frames at 30 fps). The engine refused any EXTINF finer than 1 ms and with it the whole playlist, for
  as long as the segment stayed in a client's DVR (1 h default, 4 h android_vr): about 6% of rounds. Two playlists
  fetched together (test/fixtures/youtube-odd-*.m3u8) show that YouTube prints a PDT as the frame-accurate time
  rounded to the ms: android_vr's anchor plus the exact frames to default's head is …19.990667, and default prints
  …19.991. Default lists 720 segments (60 min), android_vr 2880 (240 min), at 21:48Z and 23:01Z.
- **Times** (src/hls.ts). An EXTINF is integer µs holding `round(us · fps / 10⁶)` frames, refused unless within 1 µs
  of that; a refused one untimes its segment and the rest, never the playlist. A client takes its anchor as exact and
  times every segment at the nearest ms to anchor + frames since (halves up, integer arithmetic); a segment lasts to
  the next start. On whole-ms playlists this is the exact sum, as before. Frame times within a window stay on the
  floor frame clock from its first segment's PDT.
- **Why that is not enough.** An anchor is a rounding of a frame time whose sub-ms phase is unknown (every odd segment
  shifts it). Two anchors with no odd segment between them time every segment alike; two on either side of an odd
  segment O may differ by 1 ms after it, and an ok reveal that disagrees with a final round is penalised.
- **The time guard** (src/time-guard.ts), on the one playlist snapshot a plan is made from, in media time (summed
  EXTINF frames) to its live edge (the end of its last segment): (1) the window ends ≤ L = 10 min before the edge; (2)
  the anchor is ≥ D = 50 min before it (no exception: a stream younger than 50 min is not timed; the lead removed an
  sq-0 exemption whose premise, that a fresh stream's playlist starts at MEDIA-SEQUENCE 0, was unverified); (3) every
  odd segment from the anchor to the window's start started < G = 35 min before it; (4) the window is timed from one
  anchor, every segment from it through the window timed. A client that fails it cannot time the window (unreachable);
  the next client is asked. D ≥ G + L + 5 min, and D is under default's 60 min.
- **Proof.** Let V1, V2 both pass with an odd O between their anchors, a1 < O < a2. V2's anchor is ≥ D before its edge
  and its window ends ≤ L before it, so a2 is ≥ D − L before V2's window end; the tracking range (window + preroll +
  postroll, 70 s) plus a segment at either end is < D − L, so a2, and O, precede V1's first segment, and V1 sees O
  between its anchor and the window: O's age at V1's edge is < G. The two verifiers may select windows ending one
  segment apart (their starts may differ by 1 ms at a boundary), so their edges are within L + one segment, and O's
  age at V2's edge is < G + L + one segment. a2 is after O, so V2's depth is < G + L + one segment ≤ D, against (2).
  Both slack terms fit the 5 min margin with 60 s windows and 5 s segments. So all verifiers that pass time the window
  identically, for any number of odd segments and any phase.
- **The cross-client check** compares, exactly, the window times of every snapshot that passes the guard (planning or
  resolved while fetching). A snapshot that fails it is never committed but may still serve bytes by sq while
  fetching, so it must list the committed segments with the same frames and starts within 1 ms (two roundings of one
  frame time from anchors each off by ≤ 0.5 ms); otherwise FeedInconsistent.
- **Timing dependency.** The verifier reads until `commitMarginSecs` (45 s) before the commit deadline, so its last
  read sees the live edge up to observe + commit − 45 s after the window start, and the tracking range ends window +
  postroll after it. The guard's lag limit holds for a late retry only while observe + commit − 45 s − (window +
  postroll) ≤ L: today 90 + 480 − 45 − 65 = 460 s ≈ 7.7 min ≤ 10 min. Phases set longer than that make late retries
  abstain. Nothing checks it: the phases (the oracle config, operators/admin manifest) and L (the engine) meet in no
  single place, so it is documented here, at the phase config and in time-guard.ts.
- **Cost.** A window is read only within 10 min of the live edge. Live windows after an odd segment are unreachable
  from when it is 35 min old until default's 60 min listing has passed it (android_vr has it too): about 25 min per
  odd segment, against the 60 min of refused playlists before.

### Note, 2026-12-06

The scorer's dump check above names engine 0.3.0, as it was that day; since the frame time base the engine is 0.4.0,
and a dump made by 0.3.0 is refused by the same rule.

## 2026-12-08 — a marked anchor needs no depth (engine 0.4.1)

- **Measured.** On 2026-12-07 every verifier abstained on six windows in two runs of three (09:45–10:15Z and
  18:30–19:00Z): both clients reported a playlist anchor about 11 min deep ("less than 50 min", rule 2). The six
  failures took the feed to 6/52 = 11.5% failed rounds, over the oracle's 10% eligibility cap, so no market could open.
  The cause is YouTube re-anchoring the playlist where the camera's ingest reconnected: the listing keeps its earlier
  segments and sq numbering, and the reconnected segment carries `#EXT-X-DISCONTINUITY` and its own
  `#EXT-X-PROGRAM-DATE-TIME` (the clock jumps by a non-whole number of frames: −492 ms at sq 4671760, +5478 ms at sq
  4677982, +10.745 s at sq 4681158). A third one, at 22:45Z, is captured in test/fixtures/youtube-reanchor-itag95.m3u8
  (android_vr, fetched 2026-12-08T01:19Z, segment URIs replaced). Its `DISCONTINUITY-SEQUENCE` of 699 over about 271
  days of stream puts reconnects at about 2.6 a day, about 1.4 per 13 h operating day. Each cost 3 rounds (50 min under
  rule 2), or more when odd segments follow it: an expected 8–13% failure rate, at the cap by construction.
- **Decision.** Rule 2 holds the anchor to the depth only when the playlist does not mark it: an anchor whose segment
  carries both a DISCONTINUITY and a PDT (src/hls.ts `anchorDiscontinuity`) is a timeline's start, and the guard takes
  it at any depth. A head anchor still gets no exception (nothing tells a stream's true first segment from a playlist
  head, the reason the sq-0 exemption was removed on 2026-12-06); a DISCONTINUITY without its own PDT still untimes
  what follows, and a PDT that is not on the DISCONTINUITY's segment is an ordinary anchor.
- **Proof.** The 0.4.0 argument uses only the depth of the later anchor a2 (time-guard.ts). a2 cannot be a marked
  anchor: V1's window shares segments at or after a2 with V2's (they are within one segment at either end and 14
  segments long), and V1's playlist, listing a1 < a2 and those segments, lists a2's tags too (the tags are the stream's,
  the same in every client; both clients named the same anchor sq within minutes on 2026-12-07), so those segments are
  anchored at a2, not a1, against rule 4. When a1 is the marked one, a2 is an ordinary anchor and its depth is required
  as before. Rules 1, 3 and 4 are unchanged, so odd segments after a reconnect still block windows from when they are
  35 min old until an anchor passes them.
- **Effect.** Windows after a reconnect are readable at once: a reconnect with no odd segment after it costs only
  the round whose tracking range (window plus pre- and postroll, 70 s) covers it, and with odd segments after it about
  2 more (the 35–60 min stretch rule 3 already had). That straddling round is not unreadable but down: window
  selection (window.ts) sees the reconnect's clock jump as a hole in the feed's own timeline, so it is a committed
  feed_down round and counts toward the failure rate, as before this change. A head anchor is never marked, even if a
  listing prints a DISCONTINUITY on its head (tags on a head prove nothing: review of 2026-12-08). Version
  0.4.1: segment timing (`startAfter`) is untouched and 0.4.1 accepts a superset of the snapshots 0.4.0 accepted, so
  every 0.4.0 reading reproduces under 0.4.1, and verifiers on either version never time a window differently.
- **Residual.** The premise that every client lists the same marked anchor rests on the 2026-12-07 logs and one
  captured playlist. If a client ever listed a reconnect without its tags, two verifiers could time a window apart:
  the cross-client exact check (passing snapshots' window times) runs only when a verifier resolves a second client,
  which a plan does only on a fetch fallback, so it is not a guarantee. A simulation in review (two reconnects, odd
  segments after them, both listing lengths, every snapshot edge, five sub-ms phases, 1308 windows) found no timing
  disagreement under 0.4.1, none between 0.4.0 and 0.4.1, and readable windows up from 508 to 1088.
