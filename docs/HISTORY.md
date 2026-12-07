# History

On 7 December 2026 the repository's history was rewritten, for the author's anonymity, in two ways. Commit dates,
messages and order are unchanged throughout (hashes quoted inside commit messages were updated to their new values),
and every commit hash changed as a consequence.

1. **Author and committer email.** Every commit's email was replaced with a GitHub no-reply address. File trees are
   unchanged by this step.
2. **Machine paths in the view calibration report.** `packages/engine/calibration/view-calibration-report.json`
   (committed once, on 6 December) named its capture directories by absolute path on the author's machine. They are now
   relative to the repository root, the form the calibration tool writes since. Nothing else in the report changed:
   re-running the tool on the report's own recorded manifest, with the paths made relative, gives the new report byte
   for byte, every score, mask and threshold included. Its hash changed, and with it the hashes that pin it:

   | File | sha256 before | sha256 now |
   | --- | --- | --- |
   | `calibration/view-calibration-report.json` | `6289602b8ea8692082d239e60f92e55bf193006e537b5174d6e0acaf6c3afca1` | `301ad1e30906a8fa44e63ff4b9a51d2f06d3ccf3b8fee7347472093f2bd08f5d` |
   | `calibration/specs.lock.json` (pins the report) | `1df6d3daaafc303af741ef6d3c5fb778d9a02b36c9df5b604a4e562a9558e5ca` | `9bc7645a2f1964893a686ac63c95140d9e0ecc9efde99e8f6a65dfc5d3822b60` |

   `handcounts/held-out.json` pins the lock and `TRACKER-DECISIONS.md` quotes both, so their lines carry the new
   values. The held-out windows themselves were declared and sealed in an earlier commit, untouched by this.

The protocol's records quote some commit hashes from before the rewrite (`packages/engine/TRACKER-DECISIONS.md`, the
view calibration report and protocol, `operators/admin/RUNBOOK.md`). They are records of what was declared and when,
so they keep the old values. This table maps each quoted hash to its commit now:

| Quoted (before) | Now | Commit |
| --- | --- | --- |
| `0101d73` | `ee91d67` | 2026-12-04 feat(engine): greedy_iou_v2 tracker with identity inheritance at birth |
| `0242227` | `c2b8f4e` | 2026-12-04 docs(engine): record the edge_alignment_v1 sanity probe on Tokyo dev captures |
| `057d4d9` | `0f346f4` | 2026-12-04 style(engine): prettier formatting of the toolchain test |
| `0cec0b1` | `cef4068` | 2026-12-04 feat(engine): calibrate only what the committed view protocol declares |
| `1c47a20` | `6642d33` | 2026-12-04 docs(engine): record the side-ambiguity outcome and the freeze bundle |
| `1ee5857` | `724c977` | 2026-12-04 feat(engine): evaluate candidate tracker rules on the dev dumps in one command |
| `23d7ba5` | `e0ac5c9` | 2026-12-04 chore(chain): sync the IDLs with the source-locator and operating-hours program |
| `306f995` | `21af7e7` | 2026-12-04 docs(engine): declare appearance-specific edge_alignment_v1 references before a |
| `4f7abbd` | `6b86dc1` | 2026-12-04 feat(engine): give edge_alignment_v1 up to three appearance references |
| `4f95447` | `091ec2f` | 2026-12-04 docs(engine): declare edge_alignment_v1 before any measurement on real captures |
| `54c594a` | `7ab5754` | 2026-12-04 fix(engine): refuse an edge_alignment_v1 reference map of more than twice the e |
| `66dd269` | `f2a149e` | 2026-12-04 docs(engine): amend edge_alignment_v1 after its review, before any further real |
| `6769873` | `17c41e2` | 2026-12-06 docs(engine): estimated anchor rows are the first frame at or past the line; th |
| `6b898f3` | `5c8ac6d` | 2026-12-05 docs(engine): the Jackson dev window's blind hand count, committed by hash befo |
| `7c24cdc` | `a7b11e0` | 2026-12-04 docs(engine): declare the view calibration protocol before any calibration scor |
| `8e5fe2a` | `cafa7ef` | 2026-12-04 docs(engine): record two edge_alignment_v1 additions found by tests, before the |
| `943b17b` | `3727d77` | 2026-12-04 docs(engine): name the positive captures that hold their whole window, before a |
| `a0c24e4` | `a42d6b8` | 2026-12-04 feat(engine)!: greedy_iou_v2 joins only when a birth's position is ambiguous |
| `ab141fb` | `7dd410b` | 2026-12-04 feat(engine): calibrate identity and aim from one manifest under the amended pr |
| `b1e4584` | `1f542bd` | 2026-12-04 feat(engine)!: engine 0.2.0; a dump replays only under its own spec, to its rea |
| `cebb959` | `00a39f5` | 2026-12-04 docs(engine): amend edge_alignment_v1 after its re-review, before the code |
| `d310ea6` | `d94ef48` | 2026-12-04 docs(engine): amend the view calibration protocol for identity and aim, before  |
| `db2269c` | `2a6e352` | 2026-12-06 feat(engine): calibrate each camera in its operating hours; an obstructed windo |
| `e48a05c` | `14bb1a7` | 2026-12-04 feat(engine)!: greedy_iou_v2 is shared vehicle identity |
| `e9b2898` | `9e2dc1e` | 2026-12-04 docs(engine): record the probe of edge_alignment_v1's appearance references |
| `f4a1269` | `a15ad54` | 2026-12-04 fix(engine): a track's side is its own; a vehicle shares only its counted flag |
| `f710ae3` | `6fc0ae2` | 2026-12-06 docs(engine): the amendment's held-out consequence reaches the lock; the review |
