# Blind hand count: the procedure

The truth a window is scored against (`scripts/score.ts`, architecture §12): every vehicle that crosses the feed's
counting line in the window, counted by a person (or an agent) from the footage alone. Frozen with the scorer
(TRACKER-DECISIONS.md, "the scorer, amended … 2026-12-05"); it follows models/export/RESULTS.md §3.1, the method of
the Tokyo dev hand counts, without its overlays.

## Blindness

- The counter sees **no engine output for the window** before the truth file is committed: no dump, reading, event
  list, golden run, score, log line or detection, and no slit-scan or frame with anything drawn on it but the counting
  line. A held-out window is counted only after the freeze, by an agent that has seen none of these for it.
- The counter may see the feed's spec template (its counting line and ROI) and this procedure.
- Nothing is revised after any engine output for the window is seen. A counting error found afterwards is reported
  beside the score, never corrected in the truth, and the window is never dropped.

## Inputs

1. The window's capture directory as fetched (`report.json` and `<sq>.ts`), the feed's template name and the window
   start.
2. The slit-scans, `scripts/slitscan.ts --capture <dir> --template <feed> --start <RFC 3339> --out <dir>`. The tool
   selects the window's tracking range of segments as the engine does, validates every segment
   as the engine does, decodes **every source frame** (30 fps, not the engine's sampling) and stacks the pixels under
   the counting line, one frame per image row (two pixels tall), so a vehicle crossing the line leaves one blob. Frame
   numbers are the engine's: frame 0 is the first frame of the first segment of the tracking range. Columns are 10 s of
   window time; the left margin has a tick per second (labelled), a blue mark every 10 frames, and a bar: grey outside
   [0, 60 s), orange within 0.3 s of either window edge. The tool prints each image's sha256.
3. Frames, for every anchor row and every adjudication: the same command with `--frames <n,n,…>` writes those source
   frames whole, with the counting line drawn in red and nothing else.

## Counting rules

- **What counts:** a car, bus or truck (vans, pickups and SUVs are cars or trucks; the class is recorded, it does not
  gate) whose **anchor crosses the counting line segment**. Motorbikes, bicycles and pedestrians never count (the spec
  counts classes 2, 5 and 7 only). A parked vehicle does not count unless it drives across the line.
- **The anchor** is the bottom edge of the whole vehicle (its lowest point in the image, hidden parts included: where
  its lowest edge is, not the lowest point that can be seen), at the vehicle's horizontal centre: the point the engine
  tracks. A vehicle crosses the segment iff its anchor passes over the line between the segment's two ends; a vehicle
  passing beyond an end does not count, wherever its body goes.
- **The frame edge is not an occluder.** A vehicle clipped by the edge of the image is measured on its in-frame part:
  the bottom edge of its in-frame box, at that box's horizontal centre. Nothing beyond the image exists for the counter
  or for the engine (whose detector boxes the in-frame part too). "Hidden parts included" is about occlusion by
  something inside the image (another vehicle, a pole, snow), never about the image's edge. Jackson's line ends at the
  right frame edge (x 1279 px): a vehicle crossing there is measured on its in-frame part.
- **The anchor row** is the first frame at which the anchor is on the line or past it (in the vehicle's direction of
  travel). It is **always read on frames** (`--frames`): the bottom edge at the vehicle's horizontal centre against
  the red line, never the blob's first or last row. The blob's first (or last) row is where any part of the vehicle
  meets the line: on a slanted line a corner, 2–4 frames before the anchor. The slit-scan is for finding the vehicles;
  for each blob, open every third frame across it, then every frame between the last before the line and the first on
  or past it. When the lowest edge is hidden by something in the image as it reaches the line, the row is estimated
  on the frames (**hidden anchors**, below).
- **Window membership:** a vehicle belongs to the window iff its anchor row's window time is in **[0, 60 s)**. Rows
  outside are not listed.
- **Direction:** +1 for a vehicle moving down the image (toward the camera), −1 up; decided per feed (below), never by
  the shape of the blob alone.
- **One vehicle, one entry:** a blob is one vehicle unless the frames show more (two vehicles side by side, a vehicle
  and its trailer is one).

### Per feed

- **tokyo-yasukuni** (Japan drives on the left): direction by lane, the left-hand lanes (x < 0.56 of the frame) move
  away (−1), the right-hand lanes (x > 0.60) toward the camera (+1); at night tail- versus head-lights confirm it. Thin
  streaks at the kerb (x > 0.77) are pedestrians and cyclists on the pavement, not vehicles.
- **jackson-town-square** (TRACKER-DECISIONS.md, "Jackson Town Square geometry"): the line crosses the two approach
  lanes beyond the stop line; approaching vehicles (front and headlights toward the camera, moving down the image) are
  +1, departing ones −1. The lanes are not separated by direction along the whole line (a departing vehicle may cross
  its right part), so the direction is read on the frames when the blob's position does not settle it. A vehicle
  turning right from the left lane that passes left of the line's start (under the signal pole) does not count.

## Adjudication, on frames, before any engine output is seen

- **Edges:** every vehicle whose anchor row is within ±0.3 s of 0 or 60 s (the orange bar) is decided on its frames:
  the first frame at which its anchor is on or past the line fixes its row and so its window.
- **Unclear blobs:** a blob that may be two vehicles or none (snow, a shadow, a pedestrian, a door), a vehicle
  crossing near either end of the segment, a vehicle that stops on the line, or a turning vehicle, is decided on its
  frames.
- **Touching blobs, by rule:** whenever a blob touches or merges with another blob, or touches the end of the slit at
  the frame edge, its vehicles (how many, which, whether an anchor is hidden, and each row) are decided on the frames,
  however clear the blob looks: there the slit shows whatever is in front, so the counter's own doubt cannot be what
  calls for the frames.
- **Hidden anchors:** a vehicle whose lowest edge is hidden by something in the image (not the frame edge, above) while
  it reaches the line is decided on its frames, and its anchor row is estimated from motion, never taken from the
  lowest point that can be seen:
  1. The hidden stretch is the frames h0..h1 in which the lowest edge at the vehicle's horizontal centre is hidden.
     The frames used are **every** frame within 1 s of it, on both sides (h0 − fps ≤ k < h0 and h1 < k ≤ h1 + fps), in
     which that lowest edge is visible; open them all.
  2. In each frame used, measure the anchor's signed perpendicular distance to the counting line in pixels (positive
     before the line, negative past it).
  3. Fit the distance as a straight line in the frame number, d = a + b · k, by ordinary least squares over all the
     frames used (constant motion). The anchor row is the first frame at which the fit is on or past the line,
     ceil(−a / b), as a seen row is the first frame on or past the line. If that frame is one in which the lowest edge
     is visible, the frame decides, not the fit: the row is the first visible frame on or past the line, and the
     vehicle is `seen`. Otherwise record the vehicle with `"anchor": "estimated"`, and an adjudication
     listing every frame used with its distance, the fit (a and b) and the row.
  4. The row is **unplaced** when the frames used cannot place it: fewer than two of them; or all on one side of the
     hidden stretch, with the first and last of them less than 0.3 s apart (fewer than 9 frame intervals at 30 fps);
     or a fit that does not move towards the line (b ≥ 0: the distance is positive before the line). Then record the
     best estimate the frames allow (from a visible body point's motion, the vehicles around it, or the queue) with
     `"anchor": "unplaced"`, and an adjudication saying which of these held and how the estimate was made. The vehicle
     still counts if its estimated row is in the window, the window is still scored, and the scorer reports it beside
     the score. Window membership is decided on the estimated row in either case.
- Each decision is one line in the truth file's `adjudications`: the frames looked at and what was decided.

## The truth file

JSON, read by `src/handcount.ts` (`HandCount`):

```json
{
  "version": 2,
  "window": { "feed": "jackson-town-square", "start": "2026-12-04T17:30:00Z" },
  "footage": { "video": "3MUS7A8OTXo", "firstPdtMs": 1796391…, "fps": 30 },
  "slitscans": [{ "file": "slit--10s.png", "sha256": "…" }],
  "vehicles": [{ "frame": 312, "dir": 1, "class": "car", "lane": "approach, left", "anchor": "seen", "note": "" }],
  "adjudications": ["frames 140, 146, 152: the pickup's anchor reaches the line at 146, inside the window"]
}
```

- `footage.firstPdtMs` is the PDT of the first segment of the tracking range (the slit-scan tool prints it): frame 0.
  The scorer refuses a truth file whose footage is not its dump's.
- `version` is 2: a truth file written under this procedure says so. A file without `version` is the legacy v1
  schema (truth files written before the hidden-anchor amendment of 2026-12-06, such as the Jackson dev window's): its
  vehicles have no `anchor` field (one is refused) and read as all `seen`.
- `vehicles` lists every counted vehicle in frame order with its anchor row `frame`, never a time: the scorer derives
  the time, floor(((firstPdtMs − start) · fps + 1000 · frame) / fps) ms, with the engine's own frame clock
  (`src/frame-clock.ts`), and refuses a vehicle outside [0, 60 s).
- Each vehicle's `anchor` is required and says how its row was read: `seen` (the lowest edge visible on the line, read
  on frames), `estimated` or `unplaced` (hidden anchors, above).

## Commit by hash first

Before any engine output for the window is produced or opened: commit the truth file and record its sha256 (for dev
windows in TRACKER-DECISIONS.md, for held-out windows in the commit that adds them, all held-out windows at once). Only
then are the dumps made (`scripts/dump-detections.ts`) or opened and the window scored; `score.ts` prints each truth
file's sha256, which must be the one recorded.
