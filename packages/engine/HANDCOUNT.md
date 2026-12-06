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
3. Frames, for adjudication: the same command with `--frames <n,n,…>` writes those source frames whole, with the
   counting line drawn in red and nothing else.

## Counting rules

- **What counts:** a car, bus or truck (vans, pickups and SUVs are cars or trucks; the class is recorded, it does not
  gate) whose **anchor crosses the counting line segment**. Motorbikes, bicycles and pedestrians never count (the spec
  counts classes 2, 5 and 7 only). A parked vehicle does not count unless it drives across the line.
- **The anchor** is the bottom edge of the whole vehicle (its lowest point in the image, hidden parts included: where
  its lowest edge is, not the lowest point that can be seen), at the vehicle's horizontal centre: the point the engine
  tracks. A vehicle crosses the segment iff its anchor passes over the line between the segment's two ends; a vehicle
  passing beyond an end does not count, wherever its body goes.
- **The anchor row** is the frame at which the anchor is on the line: for a vehicle moving down the image, its front
  is lowest and reaches the line first, so the blob's **first row**; for a vehicle moving up the image, its rear is
  lowest and leaves the line last, so the blob's **last row**. Read the frame from the ticks and the 10-frame marks;
  when the reading is uncertain by more than a few frames, open the frames. When the lowest edge is hidden as it
  reaches the line (behind another vehicle, a pole or snow, or beyond the frame edge), the blob shows what hides it,
  not the vehicle: the row is estimated on the frames (**hidden anchors**, below).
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
- **Hidden anchors:** a vehicle whose lowest edge is hidden while it reaches the line is decided on its frames, and its
  anchor row is estimated from motion, never taken from the lowest point that can be seen:
  1. In the frames where the lowest edge is visible, measure the anchor's signed perpendicular distance to the counting
     line in pixels (positive before the line, negative past it).
  2. If the lowest edge is visible within 1 s before the hidden stretch and within 1 s after it, take the nearest such
     frame on each side; otherwise take the two nearest frames on the side that has them, both within 1 s of the hidden
     stretch. Assume constant motion: the distance is linear in the frame number through those two frames.
  3. The anchor row is the frame, rounded to the nearest, at which that line reaches distance 0. Record the vehicle with
     `"anchor": "estimated"`, and an adjudication naming the two frames, their distances and the row.
  4. If no two such frames exist, record the best estimate the frames allow (from a visible body point's motion, the
     vehicles around it, or the queue) with `"anchor": "unplaced"`, and an adjudication saying why. The vehicle still
     counts if its estimated row is in the window, the window is still scored, and the scorer reports it beside the
     score. Window membership is decided on the estimated row in either case.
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
