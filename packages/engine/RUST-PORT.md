# Notes for the Rust port of the engine

The Rust engine is done when it reproduces the TypeScript engine's Readings byte for byte (canonical JSON) on the
golden windows, and its tracker reproduces every run in `test/golden.json` from the committed detection dumps. The
dumps make the second check independent of ONNX Runtime: port the metric first and replay them.

Everything below is a place where "the same algorithm" is not enough.

## Inputs and evidence

- **Playlist times** (`src/hls.ts`, `src/time.ts`): PDT is strict RFC 3339 with an explicit offset, at most 3
  non-zero fraction digits, computed with integer days-from-civil. EXTINF is integer µs (at most 6 decimals) and
  holds `round(us · fps / 10⁶)` frames, refused unless within 1 µs of it (`|us · fps − frames · 10⁶| ≤ fps`); a refused
  EXTINF makes it and every later segment untimed, not the playlist refused. A segment starts at the nearest ms to
  the anchor plus its frames since it, halves up: `R(anchorMs · fps + cf · 1000, fps)`, `R(n, d) = floor((2n + d) /
  2d)` in exact integer arithmetic (`src/hls.ts startAfter`); its duration is the next start minus its own (the last
  segment's end by the same rule). A plan is used only if its playlist snapshot passes the time guard
  (`src/time-guard.ts`: lag, depth, odd-segment age and one anchor, in integer frames); the exact cross-client check
  compares the window times of every snapshot that passes it (`src/youtube.ts`).
  Frame times within a window are the floor frame clock from the first segment's PDT (`src/frame-clock.ts`), which
  a later segment's rounded start may exceed by 1 ms. A discontinuity without a new PDT makes the following
  segments untimed (not refused).
- **Segment validity** (`src/segment.ts`, `src/sps.ts`): core's strict demuxer, access units = the frames of the
  duration (`framesIn`: `round(durMs · fps / 1000)`, within 1 ms), the
  SPS's codec string and cropped size must equal the rung, and the first coded slice (first NAL of type 1–5) must be
  an IDR slice (type 5). Wrong rung is a distinct error (skip to the next client).
- **Window selection** (`src/window.ts`) uses core's `trackingRange`/`overlaps`/`contiguous`/`covers`; the
  shortfall kinds (`broken` with `sq`/`time` gap, `startsLate`, `endsEarly`) drive the classification in
  `src/youtube.ts`. The classification is a closed set (`src/errors.ts`) and the CLI exit codes are part of the
  contract with the verifier (`src/cli.ts`).

## Decode

- ffmpeg is a subprocess, fed the concatenated **video payloads** (`-f h264`), not the TS, with exactly the argument
  list in `src/decode.ts` (`-cpuflags 0 -threads 1 -fflags +bitexact`; `select`, then the explicit conversion
  `scale=flags=<convert flags>:in_color_matrix=<matrix>:in_range=<range>`, `format`, `crop`, then
  `scale=<w>:<h>:flags=<resize.scaler>`, `pad`; `-flags +bitexact`). The convert flags (`convertFlags`) are `bilinear`
  for `rounding: "fast"` (no `accurate_rnd`; fast has no chroma field, and on this build its pixels are the only ones
  SIMD changes) and `<chroma>+accurate_rnd`, plus `+full_chroma_int` if set, for `rounding: "accurate"`. Changing the
  filter order or letting ffmpeg insert its own conversion changes pixels.
- Every decoded frame is counted (a second output, `-map 0:v:0 -fps_mode passthrough -c:v wrapped_avframe -f framecrc
pipe:2`, one line per frame) and must equal the access units fed in; a sampled frame's number is its position.
- Sampling: frame k of the window is sampled iff `floor(firstPdtMs × fps / 1000) + k` is a multiple of
  `sampleEvery`; ffmpeg's `select` gets the offset.
- Luma plans (the view check's) replace the conversion and `format` with `extractplanes=y` and output `-pix_fmt gray`:
  the decoded Y plane as coded. `format=gray` is not the same (it converts, and its pixels depend on matrix and range).
- `DECODE_SELF_TESTS`: six recipes over the Boston vector segment (accurate conversion; bt601/pc against the stream's
  bt709/tv tags; fast rounding, which also pins SIMD off; the frozen spec's crop and resize; a non-zero select phase;
  the luma plane), each pinned by sha256 with its frame numbers. Run them before anything else.

## View check

- `sobel_orientation_v1` is defined in the header of `src/sobel-orientation.ts`; everything is integer. The traps:
  JS `Math.floor(a / b)` is the integer quotient only because every operand is far below 2^53 (use integer division);
  orientation bins compare `4096 × |gy| > T × |gx|` strictly; normalization hands leftover units to the largest
  remainders, lower bin first on ties; the median sorts numerically; sampled segment positions are
  `(2k + 1) × N div 10`. Pin the port with the feature hashes in test/sobel-orientation.test.ts and test/view.test.ts
  (sha256 of `encodeReference(features)`, big-endian, not the machine's byte order).
- Each sampled segment is decoded alone with `sampleEvery` = its frame count, so only its first frame is output.

## Detector

- ORT session: CPU provider, `intraOpNumThreads` = spec threads, `interOpNumThreads` 1, graph optimization "all"
  (the `ort` crate's Level3). The thread count changes floats; the native library is pinned by sha256.
- Input: BGR planes as float32 0..255, tensor [1, 3, h, w]; the model's static input shape must equal the spec's.
- Decode: anchors per stride 8/16/32 in row-major order, `cx = (o0 + gx) × s`, `w = exp(o2) × s`; class = first
  maximal class in spec order (strictly greater wins); score = obj × p; both `obj` and `score` compared with
  `conf / 1000` as f64 (`300 / 1000` must be the same double as `0.3`).
- Mapping to frame units, per axis: `x_units = round(((x × crop.w / scaled.w + crop.x) / W) × 10000)`, the same for
  y with `crop.h / scaled.h`. **JS `Math.round` rounds halves toward +∞** (`Math.round(-2.5) = -2`); Rust's
  `f64::round` rounds halves away from zero. `(v + 0.5).floor()` is not an exact emulation (`v + 0.5` itself rounds:
  0.49999999999999994 gives 1, and above 2^52 it is off by one). Emulate exactly with `let r = v.floor(); if v - r >=
0.5 { r + 1.0 } else { r }` (`v - r` is exact). Evaluate in exactly this order of operations.
- NMS: stable sort by score descending (equal scores keep anchor order), then integer IoU > nms/1000 or containment
  > contain/1000 against every kept box (cross-multiplied, no division).

## Metric (port and verify first)

- All geometry is integer: anchors doubled (`x1 + x2`, `2 × y2`) and scaled by frame width/height; cross products
  and the band test (`cross² > (2·band·H)² · |PQ|²`) need 128-bit integers (JS uses BigInt).
- Order within a sample: (1) tracks expire when `step − lastStep > maxAgeSamples`; (2) snapshot the surviving tracks
  with their boxes (`before`); (3) greedy matching: pairs with IoU ≥ iouMin, sorted by IoU descending (exact fraction
  comparison), then track id, then detection index; each accepted pair updates its track at once, in that order;
  (4) births, in detection order: each unmatched detection picks a parent (v2), becomes a track and is updated at
  once (it may count). The order matters: a vehicle's counted flag is shared, so the first of its tracks to qualify
  counts, and a birth sees its parent's side and counted flag as already updated in this sample.
- greedy_iou_v2 joins: parent candidates are the `before` tracks, with their `before` boxes, overlapping the birth by
  IoU ≥ iouMin or containment ≥ contain (containment = intersection / the smaller area); best IoU, then containment,
  then lowest id. The birth joins only if its own anchor is inside the band (`band`) or the parent's side is known and
  the birth's side is its opposite (`opposite_side`); otherwise it is a vehicle of its own. A track's side starts as
  its parent's (0 without one); the vehicle shares only `counted`.
- Update: zero crossing when the previous signed cross is non-zero and the new one is zero or of the other sign;
  `zero = prev.frame + (frame − prev.frame) · prev / (prev − cross)` as an exact fraction, kept on the track (the
  latest one). Inside the band nothing else happens. Outside: if the track's side is known and differs, the vehicle
  has not counted, and the anchor projects onto the segment, the vehicle counts, timed at the track's `zero` if it
  has one, else at this sample's frame (a joining track that never crossed the line itself: not interpolated); then
  the track's side becomes this side. Event time `floor(offsetMs + t × 1000 / fps)` floored toward −∞; count iff
  `0 ≤ tMs < lengthMs`.
- Events sorted by (tMs, track); value = number of events.

## Process hygiene

Tools run in their own process groups with deadlines that kill the group; the engine kills every live tool group and
the decoder on SIGTERM, SIGINT and SIGHUP (`src/proc.ts`), and each tool group holds a watchdog that kills the
group `ORPHAN_GRACE_MS` after the engine's deadline, in case the engine itself was killed outright. yt-dlp and deno are hash-pinned from `scripts/toolchain.env`.

A read has one deadline (`src/deadline.ts`, `READ_BUDGET_MS` from the start of `parallax read`): planning, each
fetch, the view check, the detection decode (ffmpeg's own kill time is what is left of it) and each detector pass are
raced against it, and reaching it is ReadTimedOut (exit 75), whichever stage was running. When the read ends, the CLI
kills every child still alive.
