# Tracker decisions

A dated log of the tracker rules tried on the development windows, written before each result is known. Every figure
here is **in-sample**: the three Tokyo dev windows (w1 22:44Z, w2 23:37Z, night 20:30Z, 3 Dec 2026) were used to
choose between rules, so none of these numbers is an accuracy claim. Accuracy is measured once, on held-out
hand-counted windows, against a frozen commit.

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
