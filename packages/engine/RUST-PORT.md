# Notes for the Rust port of the engine

The Rust engine is done when it reproduces the TypeScript engine's Readings byte for byte (canonical JSON) on the
golden windows, and its tracker reproduces every run in `test/golden.json` from the committed detection dumps. The
dumps make the second check independent of ONNX Runtime: port the metric first and replay them.

Everything below is a place where "the same algorithm" is not enough.

## Inputs and evidence

- **Playlist times** (`src/hls.ts`, `src/time.ts`): PDT is strict RFC 3339 with an explicit offset, at most 3
  non-zero fraction digits, computed with integer days-from-civil. EXTINF is exact decimal milliseconds; finer is
  refused. A discontinuity without a new PDT makes the following segments untimed (not refused).
- **Segment validity** (`src/segment.ts`, `src/sps.ts`): core's strict demuxer, access units = fps × EXTINF, and the
  SPS's codec string and cropped size must equal the rung. Wrong rung is a distinct error (skip to the next client).
- **Window selection** (`src/window.ts`) uses core's `trackingRange`/`overlaps`/`contiguous`/`covers`; the
  shortfall kinds (`broken` with `sq`/`time` gap, `startsLate`, `endsEarly`) drive the classification in
  `src/youtube.ts`. The classification is a closed set (`src/errors.ts`) and the CLI exit codes are part of the
  contract with the verifier (`src/cli.ts`).

## Decode

- ffmpeg is a subprocess, fed the concatenated **video payloads** (`-f h264`), not the TS, with exactly the argument
  list in `src/decode.ts` (`-cpuflags 0 -threads 1 -fflags +bitexact`, explicit `scale` conversion with the spec's
  matrix, range, scaler and flags, then `format`, `crop`, `scale`, `pad`, `-flags +bitexact`). Changing the filter
  order or letting ffmpeg insert its own conversion changes pixels.
- Sampling: frame k of the window is sampled iff `floor(firstPdtMs × fps / 1000) + k` is a multiple of
  `sampleEvery`; ffmpeg's `select` gets the offset.
- `DECODE_SELF_TEST` pins the hash of a fixed decode of the Boston vector segment; run it before anything else.

## Detector

- ORT session: CPU provider, `intraOpNumThreads` = spec threads, `interOpNumThreads` 1, graph optimization "all"
  (the `ort` crate's Level3). The thread count changes floats; the native library is pinned by sha256.
- Input: BGR planes as float32 0..255, tensor [1, 3, h, w]; the model's static input shape must equal the spec's.
- Decode: anchors per stride 8/16/32 in row-major order, `cx = (o0 + gx) × s`, `w = exp(o2) × s`; class = first
  maximal class in spec order (strictly greater wins); score = obj × p; both `obj` and `score` compared with
  `conf / 1000` as f64 (`300 / 1000` must be the same double as `0.3`).
- Mapping to frame units, per axis: `x_units = round(((x × crop.w / scaled.w + crop.x) / W) × 10000)`, the same for
  y with `crop.h / scaled.h`. **JS `Math.round` rounds halves toward +∞** (`Math.round(-2.5) = -2`); Rust's
  `f64::round` rounds halves away from zero. Use `(v + 0.5).floor()`. Evaluate in exactly this order of operations.
- NMS: stable sort by score descending (equal scores keep anchor order), then integer IoU > nms/1000 or containment
  > contain/1000 against every kept box (cross-multiplied, no division).

## Metric (port and verify first)

- All geometry is integer: anchors doubled (`x1 + x2`, `2 × y2`) and scaled by frame width/height; cross products
  and the band test (`cross² > (2·band·H)² · |PQ|²`) need 128-bit integers (JS uses BigInt).
- Greedy matching: pairs with IoU ≥ iouMin, sorted by IoU descending (exact fraction comparison), then track id,
  then detection index. Tracks expire when `step − lastStep > maxAgeSamples`, before matching.
- greedy_iou_v2 inheritance: candidates are the tracks alive at the start of the sample with the box they had then;
  best IoU, then containment, then lowest id.
- Zero crossing: when the previous signed cross is non-zero and the new one is zero or of the other sign;
  `zero = prev.frame + (frame − prev.frame) · prev / (prev − cross)` as an exact fraction; event time
  `floor(offsetMs + zero × 1000 / fps)` floored toward −∞; count iff `0 ≤ tMs < lengthMs`.
- Events sorted by (tMs, track); value = number of events.

## Process hygiene

Tools run in their own process groups with deadlines that kill the group; the engine kills every live tool group and
the decoder on SIGTERM/SIGINT (`src/proc.ts`). yt-dlp and deno are hash-pinned from `scripts/toolchain.env`.
