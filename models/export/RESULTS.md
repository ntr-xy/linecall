# YOLOX-m at a rectangular input: export, validation, speed

> **Superseded counts (4 Dec).** The per-window counts and per-event model times in §3 (and §3.3's band-edge
> analysis) were produced with ffmpeg's implicit YUV→BGR conversion, which the engine no longer uses: pixels now come
> from the explicit conversion the spec states (`decode.convert`), so the engine's counts on these captures differ.
> The engine's current outputs and their errors against the hand counts are pinned in
> `packages/engine/test/golden.json`. The **hand counts** (§3.1–3.2: 38 = 27/11, 52 = 33/19, 5 = 4/1, and the
> per-vehicle verdicts) are unaffected and remain the reference; so are the export (§1), input size (§2) and speed (§4).

> References to "the plan" and "FINDINGS" point to the project's private working notes (docs/, spikes/), which are not in this repository; every number this document relies on is quoted inline. Validation scratch code (rectangular counter, slit-scan tool, benchmark, tracker replay) also lived outside the repo; the auditable record is the tables and the images in `slitscan/`. Reproduction of the export is verified on macOS arm64 only (Linux x86_64 pulls CUDA wheels from PyPI and is untested).

Workstream C, 3–4 Dec 2026. The question (plan §3.4, fix 1): can YOLOX-m run on a rectangular input instead of
640×640, so the Tokyo ROI (755×346 px) is not ~54% grey padding, and does it count exactly as well?

**Answer.**
- **Model:** YOLOX-m at **640×320** (W×H), sha256 `255ab6b6…d074`, exported by a pinned recipe that reproduces it
  byte for byte (5 runs on this machine; other machines untested). Manifest source kind `export`.
- **Speed:** ~2× faster than 640×640 (paired ratio 1.97 at 8 threads, 2.21 at 4), measured under heavy contention.
- **Counting: the gate fails on one event.** Night and w2 agree with 640×640 vehicle for vehicle (event times within
  0.01 s). On w1 the 640×320 model counts one box truck twice as it crawls over the line (39 vs 38): a duplicate
  box's bottom edge ends 1 px past the hysteresis band, where 640×640's ends just inside it (3.3); stable across
  thread counts. Neither model is exact on w1 against the hand truth: both count one truck in the wrong direction.
- **Hand truths** for these captures under today's counter: night 5 (4 down / 1 up), w1 38 (27/11), w2 52 (33/19).
  The FINDINGS figures (1, 35, 57) are superseded.

## 1. The model

| | |
|---|---|
| File | `yolox_m_640x320.onnx` (fetched by `bun run fetch-models`, which runs the recipe) |
| sha256 | `255ab6b6f02ffd49da9f5d31901060b7de53cd08f2a45c1edd3e4628e84bd074` (101 331 262 bytes) |
| Input | `images` [1, 3, 320, 640] (H × W = 320 × 640), BGR 0..255, ROI scaled to fit, top-left, padded with 114 |
| Output | `output` [1, 4200, 85]: 80×40 + 40×20 + 20×10 anchors (strides 8/16/32), row-major per stride; per anchor 4 raw box terms, then sigmoided objectness and 80 sigmoided class scores. Same format as the official export (8400 anchors at 640×640); decode with the grid as in the spike's `detect.ts`, with `W/s × H/s` cells per stride. |
| Weights | official `yolox_m.pth`, release 0.1.1rc0, sha256 `60076992b32da82951c90cfa7bd6ab70eba9eda243e08b940a396f60ac2d19b6` |
| Licence | Apache-2.0 (YOLOX code and weights) |

### Recipe (`models/export/`)

- `export.sh <exp.py> <weights.pth> <out.onnx>`: sparse-fetches YOLOX at commit `6ddff4824372906469a7fae2dc3206c7aa4bbaee`
  (main, 8 Jun 2025, version 0.3.0 plus fixes) into `.cache/` and runs YOLOX's own `tools/export_onnx.py` unmodified:
  `replace_module(SiLU)`, `decode_in_inference = False`, opset 11, then onnxsim.
- `yolox_m_640x320.py`: YOLOX's `exps/default/yolox_m.py` (depth 0.67, width 0.75) with `test_size = (320, 640)`.
- `pyproject.toml` + `uv.lock` + `.python-version`: CPython 3.11.15, torch 2.4.1, torchvision 0.19.1, onnx 1.17.0,
  onnxsim 0.4.36, onnxruntime 1.20.1 (onnxsim's check), numpy 1.26.4, and the small modules `yolox.utils` imports.
  Wheels only (`no-build`); the lock covers macOS arm64 and Linux x86_64.
  - torch 2.4 is the last release with `torch.onnx._export`, which YOLOX's exporter calls; later torch would need a
    patched exporter. onnxsim 0.4.36 has no CPython 3.12 macOS wheel, hence 3.11.
- `scripts/fetch-models.ts` downloads the weights to `models/export/.cache/weights/<sha256>.pth`, checks their sha256,
  runs `export.sh`, and installs the output only if it hashes to the manifest key.

### Reproducibility: byte-identical

| Run | How | sha256 |
|---|---|---|
| 1 | YOLOX checkout in scratch, venv from the lock, scratch exp file | `255ab6b6…d074` |
| 2 | same, again | `255ab6b6…d074` |
| 3 | `export.sh` from a fresh venv and a fresh sparse YOLOX fetch, different exp and output paths | `255ab6b6…d074` |
| 4 | `export.sh` with `OMP_NUM_THREADS=1` | `255ab6b6…d074` |
| 5 | `bun scripts/fetch-models.ts` end to end (weights downloaded, exported, verified) | `255ab6b6…d074` |

All on one M2 Max (macOS, arm64). **Not verified:** a second machine or Linux x86_64. The export's random dummy
input (`torch.randn`) only drives tracing, and BN folding and onnxsim's constant folding are deterministic here, so the
file is expected to reproduce on other machines with the same wheels, but that is untested. If it ever doesn't,
`fetch-models` fails loudly with both hashes and the file must be hosted (manifest kind `url`).

Control: the same toolchain at 640×640 gives the official file's graph (same opset, op counts, 224 initializers,
input and output names and shapes) except that the Focus stem's strided slices are 4 `Slice` ops instead of 8 (354
vs 358 nodes; torch 2.4 vs 1.7 exporter). Its outputs agree with the official `yolox_m.onnx` to max |Δ| 2.2e-5
(mean 4.7e-8) on a random 0..255 input, and it counts w1 identically to the official file (3.3).

## 2. Input size: 640×320

The ROI is scaled by `r = min(W_in / w_roi, H_in / h_roi)` and placed top-left; everything below or right of it is
padding. At 640 wide:

| ROI | aspect | 640×640: r, ROI in input, padding | 640×320 | 640×288: r |
|---|---|---|---|---|
| Tokyo Yasukuni-dori, 755×346 (spec roi 0.23–0.82 × 0.50–0.98) | 2.18 | 0.848, 640×293, 54% | **0.848**, 640×293, 8% | 0.832 |
| Jackson A: street along the bottom, x 0–1 × y 0.75–1 (1280×180) | 7.1 | 0.500, 640×90, 86% | 0.500, 640×90, 72% | 0.500 |
| Jackson B: both streets, x 0–1 × y 0.45–1 (1280×396) | 3.2 | 0.500, 640×198, 69% | 0.500, 640×198, 38% | 0.500 |
| Jackson C: right-hand street, near part, x 0.62–1 × y 0.55–1 (486×324) | 1.5 | 1.317, 640×427, 33% | 0.988, 480×320, 25% | 0.889 |
| Jackson D: right-hand street to the far end, x 0.62–1 × y 0.40–1 (486×432) | 1.1 | 1.317, 640×569, 11% | 0.741, 360×320, 44% | 0.667 |

- **320 is the smallest multiple of 32 that holds Tokyo's ROI at exactly the validated scale** (r = 0.848 is set by the
  width, so the ROI is 293 rows tall in both models and the detector sees the same pixels). 288 would shrink every
  vehicle by 1.8% relative to what was validated, for 10% fewer pixels.
- **One model for all feeds:** any ROI at least 2:1 wide is seen at the same scale as by 640×640 (Tokyo, Jackson A
  and B). An ROI up to 320 px tall is seen at native resolution or better (Jackson C: 0.99). Only a tall ROI narrower
  than 2:1 (Jackson D, reaching the far end of the right-hand street where cars are ~15 px) would be downscaled, and
  that is geometry to avoid anyway: the counting line belongs where vehicles are large. Jackson's geometry is not fixed;
  the ROIs above are read off one live 720p frame (`DoUOrTJbIu4`, 4 Dec 02:49 UTC) and are illustrations, not
  proposals.
- Wider than 640 is never needed at 720p: a full-width ROI is 1280 px and both models halve it.

## 3. Validation on the three Tokyo windows

**Pipeline.** The spike counter (`spikes/s2-count` as of 3 Dec evening) copied outside the repo and changed only to
take `input: [w, h]` instead of a square `inputSize`: the letterbox pads to w×h, the tensor is [1, 3, h, w], and the
decode grid has w/s × h/s cells per stride (plus a check that the output has as many anchors as the grid). Spec as
`spikes/s2-count/specs/tokyo-yasukuni.json`: ROI 0.23–0.82 × 0.50–0.98, line y = 0.76 from x 0.25 to 0.80, band
0.006, classes car/bus/truck, conf 0.3, NMS 0.5, containment 0.8, tracker IoU 0.2 / max age 4, 10 fps (every 3rd
frame), 8 ORT threads, onnxruntime-node 1.31.1, ffmpeg 9.0.2, 5 s pre/post-roll, crossings counted by interpolated
event time in [start, start + 60 s). Nothing was tuned. The two runs differ only in the ONNX file and `input`.

Captures: S1, itag 95, `spikes/s1-segments/out/ErHJBXTmm2Q/<start − 5 s>/C@95+roll2`, 15 segments (750 detector
frames) each.

| Window (UTC) | Hand truth (3.1) | 640×640 (official) | 640×320 | Per-vehicle, 640×640 vs 640×320 |
|---|---|---|---|---|
| night 20:30:00 (05:30 JST) | **5** (4 down / 1 up) | 5 (4/1), exact | 5 (4/1), exact | identical: 5 matched, all \|Δt\| < 0.005 s |
| w1 22:44:00 | **38** (27 down / 11 up) | 38 (26/12): one vehicle counted in the wrong direction | 39 (27/12): the same wrong direction, **plus one double** | 38 matched (max \|Δt\| 0.01 s); **one extra event in 640×320** at 40.64 s |
| w2 23:37:00 | **52** (33 down / 19 up) | 52 (33/19), exact | 52 (33/19), exact | identical: 52 matched, max \|Δt\| 0.01 s |

"down" = toward the camera = `dir +1` (right-hand lanes); "up" = away = `dir −1` (left-hand lanes). Events were
matched on direction, \|Δt\| ≤ 0.5 s and \|Δx\| ≤ 0.05; every match is in fact within 0.01 s (one 10 fps sample is
0.1 s), with the same class, so there are no swaps.

**Gate (per-vehicle agreement with 640×640 under the identical pipeline): FAILED on w1** by one event; passed on
night and w2. The extra event is a second count of a box truck that crawls over the line for ~8 s at a red light
(rows 37–38 of the w1 table). The 640×640 model has its own error on the same window (a direction swap, row 2), so
neither model is per-vehicle exact against the hand truth on w1.

The FINDINGS figures (35 = 10/25, 57 = 21/36, night 1) are not reproduced by today's counter on these captures (as
workstream B also found: 38, 52, 5); they came from an earlier code state. The hand truths here replace them.

### 3.1 Hand truth: method

For each window, `slit2.ts` (a scratch extension of `spikes/s2-count/slitscan.ts`, not committed) stacks the pixels
of the counting line (y = 547 px, x 320–1024, halved horizontally) from **every** source frame (30 fps), so each
vehicle crossing the line leaves one blob whose height is the time it spends on the line. Columns are 10 s of window
time (the first from −3 s, the last to +63 s); the margin has a tick per second, a label every 5 s, and a green bar
outside [0, 60). Both models' events are drawn at (event time, anchor x): 640×640 just left (red = down, cyan = up),
640×320 just right (yellow = down, magenta = up). The columns were read at 2× zoom.

Rules applied to every blob and every event:
- A blob is a vehicle if it is car-, bus- or truck-shaped and in a traffic lane. Motorbikes are excluded by
  definition (several cross in each window; neither model counts one). Thin streaks at the kerbs (x > 0.77:
  pedestrians and cyclists on the pavement) are not vehicles.
- Direction is the lane: Japan drives on the left, so the left-hand lanes (x < 0.56) move away (up) and the
  right-hand lanes (x > 0.60) toward the camera (down); at night tail- versus head-lights confirm it.
- Time: the anchor is the box's bottom edge, which for a downward vehicle is its front (the blob's first row) and for
  an upward one its rear (the blob's last row). A vehicle belongs to the window if that row is in [0, 60). The only
  blob within ±0.3 s of a window edge is the night window's first car (row 1 of its table).
- Every event is matched to a blob (real), to a blob that already has an event (double), or to nothing (false
  positive); every in-window blob without an event is a miss. Anything unclear on the slit-scan was checked on the
  frames themselves (ROI crops with the line drawn).

Images in `models/export/slitscan/`: `night-2026-12-03T2030Z.png`, `w1-2026-12-03T2244Z.png`,
`w2-2026-12-03T2337Z.png` (whole windows, both models overlaid), `w1-frames-t-0.4_0.9_1.7_2.6.png` and
`w1-frames-t37.9_40.6_43.4.png` (frames for the two w1 disputes, 2×2 and 1×3; red line = counting line).

### 3.2 Per-event verdicts

No misses and no false positives in any window for either model. Every event is a real car/bus/truck crossing in the
stated direction except the two bold w1 rows.

**Night, 20:30:00Z**

| # | t 640×640 (s) | t 640×320 (s) | dir | x | class | verdict |
|---|---|---|---|---|---|---|
| 1 | 0.02 | 0.02 | up | 0.474 | car | real crossing; boundary: by the interpolated anchor time it is 0.02 s inside the window (slit-scan blob ends at ≈0.0 s, not resolvable by eye) |
| 2 | 1.07 | 1.07 | down | 0.678 | car | real crossing |
| 3 | 3.06 | 3.06 | down | 0.669 | car | real crossing |
| 4 | 4.42 | 4.42 | down | 0.700 | car | real crossing |
| 5 | 18.62 | 18.62 | down | 0.628 | bus | real crossing |

Also on the slit-scan: two cars at about −1.9 s (previous window) and a light on the right-hand pavement at ~39 s.

**w1, 22:44:00Z**

| # | t 640×640 (s) | t 640×320 (s) | dir | x | class | verdict |
|---|---|---|---|---|---|---|
| 1 | 1.51 | 1.52 | up | 0.477 | truck | real crossing |
| 2 | 1.68 | 1.69 | up | 0.660 | truck | **real vehicle, wrong direction (both models)**: a flatbed truck moving down, front on the line at ≈1.5 s. Its track was replaced by a new one born inside the band; a frame later the detector boxed only part of the truck and the box bottom jumped from 0.777 back to 0.744, so the new track went below → above and counted up (frames: w1-frames-t-0.4_0.9_1.7_2.6.png) |
| 3 | 3.29 | 3.29 | down | 0.685 | car | real crossing |
| 4 | 4.84 | 4.84 | down | 0.673 | car | real crossing |
| 5 | 6.68 | 6.68 | up | 0.526 | car | real crossing |
| 6 | 7.56 | 7.56 | down | 0.674 | car | real crossing |
| 7 | 8.08 | 8.08 | up | 0.475 | car | real crossing |
| 8 | 8.90 | 8.90 | down | 0.680 | car | real crossing |
| 9 | 9.54 | 9.54 | down | 0.622 | car | real crossing |
| 10 | 9.88 | 9.88 | down | 0.725 | car | real crossing |
| 11 | 10.38 | 10.38 | up | 0.524 | car | real crossing |
| 12 | 10.88 | 10.88 | down | 0.717 | truck | real crossing |
| 13 | 11.20 | 11.20 | down | 0.670 | car | real crossing |
| 14 | 12.88 | 12.88 | down | 0.626 | car | real crossing |
| 15 | 13.26 | 13.26 | up | 0.528 | car | real crossing |
| 16 | 13.98 | 13.99 | down | 0.717 | truck | real crossing |
| 17 | 14.97 | 14.97 | down | 0.617 | truck | real crossing |
| 18 | 14.99 | 14.99 | down | 0.678 | car | real crossing |
| 19 | 15.18 | 15.18 | up | 0.521 | car | real crossing |
| 20 | 15.69 | 15.69 | down | 0.723 | truck | real crossing |
| 21 | 17.98 | 17.98 | down | 0.624 | car | real crossing |
| 22 | 21.00 | 21.00 | up | 0.521 | car | real crossing |
| 23 | 22.29 | 22.29 | down | 0.679 | car | real crossing |
| 24 | 22.39 | 22.38 | down | 0.621 | bus | real crossing |
| 25 | 22.89 | 22.89 | up | 0.523 | car | real crossing |
| 26 | 24.31 | 24.31 | down | 0.627 | car | real crossing |
| 27 | 25.11 | 25.11 | up | 0.526 | truck | real crossing |
| 28 | 25.79 | 25.79 | down | 0.734 | truck | real crossing |
| 29 | 26.71 | 26.71 | down | 0.676 | car | real crossing |
| 30 | 27.44 | 27.44 | up | 0.475 | bus | real crossing |
| 31 | 28.74 | 28.74 | down | 0.679 | car | real crossing |
| 32 | 29.25 | 29.25 | up | 0.473 | car | real crossing |
| 33 | 31.13 | 31.13 | down | 0.672 | truck | real crossing |
| 34 | 33.56 | 33.56 | down | 0.673 | car | real crossing |
| 35 | 34.06 | 34.06 | down | 0.733 | car | real crossing |
| 36 | 37.85 | 37.84 | down | 0.673 | bus | real crossing |
| 37 | 40.29 | 40.28 | down | 0.620 | truck | real crossing |
| 38 | – | 40.64 | down | 0.672 | truck | **double (640×320 only)**: the box truck counted at 37.85 crawls over the line; see 3.3 (frames: w1-frames-t37.9_40.6_43.4.png) |
| 39 | 54.13 | 54.13 | down | 0.620 | truck | real crossing |

Also on the slit-scan: motorbikes at ~1 s and ~13.4 s, a pedestrian on the right-hand pavement at ~9.3 s, and a thin
slow streak at x ≈ 0.42 from ~41 s (a pedestrian). None is a vehicle crossing.

**w2, 23:37:00Z**

| # | t 640×640 (s) | t 640×320 (s) | dir | x | class | verdict |
|---|---|---|---|---|---|---|
| 1 | 13.21 | 13.21 | up | 0.435 | truck | real crossing |
| 2 | 14.64 | 14.64 | down | 0.672 | truck | real crossing |
| 3 | 14.92 | 14.92 | up | 0.414 | car | real crossing |
| 4 | 16.72 | 16.72 | down | 0.711 | car | real crossing |
| 5 | 16.82 | 16.82 | up | 0.418 | bus | real crossing |
| 6 | 17.48 | 17.48 | down | 0.670 | car | real crossing |
| 7 | 17.94 | 17.94 | down | 0.623 | car | real crossing |
| 8 | 19.42 | 19.42 | down | 0.673 | car | real crossing |
| 9 | 20.48 | 20.47 | down | 0.701 | car | real crossing |
| 10 | 20.90 | 20.90 | down | 0.621 | car | real crossing |
| 11 | 21.21 | 21.21 | up | 0.477 | car | real crossing |
| 12 | 21.97 | 21.97 | down | 0.623 | car | real crossing |
| 13 | 22.02 | 22.02 | down | 0.678 | car | real crossing |
| 14 | 23.85 | 23.85 | up | 0.429 | car | real crossing |
| 15 | 24.42 | 24.42 | up | 0.522 | car | real crossing |
| 16 | 24.70 | 24.70 | down | 0.678 | car | real crossing |
| 17 | 24.73 | 24.73 | up | 0.474 | car | real crossing |
| 18 | 26.84 | 26.84 | down | 0.678 | car | real crossing |
| 19 | 27.24 | 27.25 | down | 0.739 | car | real crossing |
| 20 | 27.55 | 27.55 | down | 0.620 | car | real crossing |
| 21 | 27.78 | 27.78 | up | 0.474 | truck | real crossing |
| 22 | 28.72 | 28.72 | up | 0.524 | car | real crossing |
| 23 | 29.05 | 29.05 | down | 0.622 | car | real crossing |
| 24 | 29.84 | 29.84 | down | 0.669 | car | real crossing |
| 25 | 30.95 | 30.94 | up | 0.518 | car | real crossing |
| 26 | 31.55 | 31.55 | down | 0.720 | car | real crossing |
| 27 | 32.10 | 32.10 | up | 0.429 | truck | real crossing |
| 28 | 32.86 | 32.86 | up | 0.471 | car | real crossing |
| 29 | 32.99 | 32.99 | down | 0.666 | car | real crossing |
| 30 | 34.10 | 34.10 | up | 0.527 | car | real crossing |
| 31 | 35.66 | 35.66 | down | 0.674 | car | real crossing |
| 32 | 36.75 | 36.76 | down | 0.664 | car | real crossing |
| 33 | 36.77 | 36.77 | down | 0.620 | car | real crossing |
| 34 | 38.81 | 38.81 | down | 0.676 | car | real crossing |
| 35 | 41.64 | 41.65 | down | 0.675 | truck | real crossing |
| 36 | 43.35 | 43.35 | down | 0.711 | car | real crossing |
| 37 | 44.71 | 44.71 | down | 0.712 | car | real crossing |
| 38 | 45.30 | 45.30 | down | 0.638 | truck | real crossing |
| 39 | 46.18 | 46.18 | down | 0.674 | car | real crossing |
| 40 | 49.03 | 49.03 | up | 0.476 | truck | real crossing |
| 41 | 49.34 | 49.34 | down | 0.674 | car | real crossing |
| 42 | 50.49 | 50.49 | up | 0.522 | car | real crossing |
| 43 | 50.98 | 50.99 | down | 0.712 | bus | real crossing |
| 44 | 51.34 | 51.34 | up | 0.472 | car | real crossing |
| 45 | 52.46 | 52.46 | down | 0.671 | car | real crossing |
| 46 | 52.48 | 52.48 | up | 0.527 | car | real crossing |
| 47 | 52.82 | 52.82 | up | 0.471 | car | real crossing |
| 48 | 53.58 | 53.58 | down | 0.722 | car | real crossing |
| 49 | 55.06 | 55.06 | down | 0.676 | car | real crossing |
| 50 | 56.66 | 56.66 | down | 0.736 | bus | real crossing |
| 51 | 57.15 | 57.15 | up | 0.477 | car | real crossing |
| 52 | 59.36 | 59.36 | down | 0.620 | car | real crossing |

Also on the slit-scan: nothing crosses in 0–13 s (red light both ways); motorbikes at ~25.4, ~33.5, ~37 and ~53.7 s;
cyclists or pedestrians at the right-hand kerb (~30–35 s, ~43–45 s).

### 3.3 Why w1 differs: one pixel at the band edge

Replaying both models' detections (`--dump`) through the tracker around 40.6 s:
- Both models track the box truck as one vehicle (counted at 37.85 s) until frame 1377, when the detector starts
  boxing its cab separately (y 0.721–0.794, "car") from the whole truck (y 0.659–0.75x, "truck"). Containment NMS
  keeps both: only ~60% of the cab box lies inside the truck box, below the 0.8 threshold. The cab box keeps the
  existing track; the truck box starts a new one above the line (side −1).
- The new track's bottom edge creeps down with the truck: 0.752, 0.756, 0.760, and at frame 1389 **0.76582 in
  640×640 and 0.76726 in 640×320**. The band's lower edge is 0.766 (line 0.76 + band 0.006). So 640×640 stays inside
  the band (side unknown, no count) and 640×320 crosses it by 0.0013 of frame height (~1 px at 720p) and counts a
  second crossing. The box then disappears.

The difference is a stable property of the input shape, not run-to-run noise:

| w1 run | count | per-vehicle vs the 8-thread run of the same model |
|---|---|---|
| 640×640 official, 4 threads | 38 (26/12) | identical (max \|Δt\| 0.00 s) |
| 640×320, 4 threads | 39 (27/12) | identical, including the 40.64 s double |
| 640×640 re-exported with this recipe, 8 threads | 38 (26/12) | identical to the official 640×640 |

So the toolchain is not the cause (the re-exported 640×640 matches the official one), and the thread count does not
flip it either way. The weakness the double exposes is in the pipeline, not the model: a duplicate whole-vehicle box
on a slow truck starts a track next to the line, and whether it then counts depends on a pixel. The 640×640 model
has the same duplicate track and escapes by 0.0002 of frame height. The direction error at 1.68 s (both models) is
the same family: a track lost and re-born inside the band, then a box-edge jump. Neither was tuned here.

## 4. Speed

**Contention.** Every measurement here ran while other agents were running inference and Rust builds on the same
M2 Max (12 cores): 1-minute load average 16–30 during the validation runs and 52–84 during the speed runs. Absolute
times are therefore 2–5× the uncontended figures in FINDINGS (YOLOX-m 640×640: 156 ms/frame at 8 threads, 252 at 4,
~95 s per window) and swing from run to run. Two methods:

1. **Paired, interleaved (the number to use).** `bench2.ts` loads both models in one process with the same thread
   count and alternates them inference by inference (order flipped every pair) on the same 20 real w2 frames, 40
   pairs per run, so both models see the same load at the same moment. Times are `detect()` (HWC→CHW, `session.run`,
   decode, NMS), as in the counter. Three runs per thread count, 8 and 4 alternating.
2. **Whole windows (`count.ts`, as validated).** Wall time for a 15-segment capture (750 detector frames; a window
   with 5 s pre/post-roll needs 700), and the counter's mean detector ms/frame. These were run back to back, not
   interleaved, so the load differs between them; they are listed as measured. A planned 3× set of whole-window runs
   for each model and thread count was stopped after one run: at load ~60 a single run took 11 min and the numbers
   were dominated by the load, not the model.

**Paired (ms/frame, `detect()`):**

| Threads | Run | load (1 min) | 640×640 min / median | 640×320 min / median | paired ratio (median of per-pair 640×640 ÷ 640×320) |
|---|---|---|---|---|---|
| 8 | 1 | 59.9 | 406 / 496 | 152 / 253 | 2.03 |
| 8 | 2 | 61.7 | 399 / 582 | 165 / 320 | 1.97 |
| 8 | 3 | 76.9 | 711 / 843 | 215 / 468 | 1.80 |
| 4 | 1 | 55.8 | 310 / 366 | 159 / 184 | 1.95 |
| 4 | 2 | 75.5 | 536 / 749 | 177 / 359 | 2.21 |
| 4 | 3 | 84.3 | 512 / 750 | 164 / 381 | 2.23 |

Across the three runs: **8 threads: min 399 vs 152 ms, median-of-medians 582 vs 320 ms, ratio median 1.97 (range
1.80–2.03). 4 threads: min 310 vs 159 ms, median-of-medians 749 vs 359 ms, ratio median 2.21 (1.95–2.23).** The
speed-up is the pixel ratio (2×), as expected for a fully convolutional network.

**Whole windows at 8 threads** (750 frames; wall s / mean detector ms per frame):

| Capture | load before | 640×640 | 640×320 |
|---|---|---|---|
| night | 17.7 / 16.2 | 184.5 s / 244 ms | 147.6 s / 196 ms |
| w1 | 15.8 / 26.4 | 216.3 s / 286 ms | 96.9 s / 128 ms |
| w2 | 96.7 / 30.6 | 297.0 s / 394 ms | 331.7 s / 441 ms |
| w2 (speed set, stopped) | 33.7 / 59.0 | 343.2 s / 455 ms; a later run at load 53: 642 s / 852 ms | 281.8 s / 374 ms |

**Projection (not measured):** applying the paired ratios to the uncontended FINDINGS figures (156 ms/frame and
~95 s per window at 8 threads, 252 ms/frame at 4), 640×320 would be ~80 ms/frame and **~50 s per 60 s window at
8 threads**, and ~115 ms/frame (~80 s per window) at 4 threads. For plan §3.4 that is 3 feeds × 3 verifiers × ~50 s
≈ 450 s of 8-thread work per round instead of ~855 s. An uncontended measurement on an idle machine is still to do.

## 5. Open questions and what was not done

- **Decision needed on the gate.** 640×320 fails the strict per-vehicle gate on w1 by one event that sits 1 px past
  the hysteresis band. Options: accept the model (the plan's 15-minute-cadence fallback then isn't needed), or keep
  640×640 and the fallback. Either way the tracker's handling of duplicate boxes on slow vehicles (a new track born
  next to the line; a box edge jumping across it) decides these cases for both models, and is the engine's to fix.
  Nothing was tuned here.
- **Cross-machine reproducibility** of the export (Linux x86_64, other Macs) is untested; the lock covers both
  platforms.
- **Uncontended speed** is unmeasured; the paired ratio is solid, the absolute numbers are not.
- **Build-time licences:** the export toolchain includes BSD-licensed packages (torch, torchvision, numpy, psutil)
  and opencv-python-headless (Apache-2.0, with LGPL ffmpeg inside the wheel). They run only at export time and
  nothing from them ships; the model file is Apache-2.0.
- **Static vs dynamic input.** The spec carries `detector.input` beside the model's sha256; with static exports the
  engine must check that they agree. A single export with dynamic H/W would make `input` meaningful on its own, at
  the cost of departing from the official export (and possibly some speed); not explored.
- The spike counter changes (rectangular input), `slit2.ts`, the paired benchmark and the tracker replay live in a
  scratch directory and are not committed (spike code). The rectangular decode needs to land in `packages/engine`
  with its restructuring: pad to `input` [w, h], tensor [1, 3, h, w], and w/s × h/s grid cells per stride.
