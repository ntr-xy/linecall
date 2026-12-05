# Golden vectors

Shared test vectors for the layouts that `crates/parallax-core` (Rust) and `packages/core` (TypeScript) must agree on.
Both test suites read these files; neither generates them from its own code.

| File | Locks | Checked by |
|---|---|---|
| `jcs.json` | integer-only RFC 8785 canonical JSON: outputs, refused values, refused non-canonical bytes | TS (Rust when the engine is ported) |
| `spec_hash.json` | `sha256("parallax/spec/v1\n" ‖ canonical bytes)`; spec v1 schema accept/reject cases; each valid spec's detection recipe and `sha256("parallax/detection-recipe/v1\n" ‖ JCS(recipe))`, and the fields that do and do not change it | Rust (hash), TS (hash + schema + recipe) |
| `status.json` | reading status names ↔ u8 codes | Rust, TS |
| `commitment.json` | commit preimage (156 bytes) and hash; reveals that must be refused | Rust, TS |
| `evidence.json` | evidence root over `(sq u64 LE ‖ payload sha256)*`, including a real S1 window | Rust, TS |
| `mpegts.json` + `mpegts/*.mpegts` | video payload of a segment: fixtures, damaged copies that must be refused, and changes that must not alter the payload | TS (Rust when the engine is ported) |
| `source.json` | source locator: 34-byte binary form, `<platform>:<id>` text form, JSON form; each refusal reason | Rust (binary, text), TS (binary, text, JSON) |
| `reading.json` | Reading v2 schema cases (source, identity and aim results, the view rule), canonical form, signing digest, reveal, checks against a spec and a round's source | TS |
| `lmsr.json` | Q48 LMSR outputs (snapshot) | Rust |

## Where they come from

- `reference.py` is an independent implementation (Python standard library only) that writes every file except
  `lmsr.json`. `python3 -I vectors/reference.py --check` fails if any file differs from what it produces
  (part of `scripts/check.sh`).
- `lmsr.json` is a snapshot of the Rust fixed-point implementation:
  `cargo run -p parallax-core --example lmsr_snapshot > vectors/lmsr.json`. Fixed-point results have no independent
  source; accuracy bounds are tested in `crates/parallax-core/src/lmsr.rs`.
- `evidence-tokyo-2244.json` is an input: the segment list of the Tokyo (`ErHJBXTmm2Q`) window 2026-12-03T22:44:00Z from
  spike S1, with payload hashes computed by `reference.py`'s demuxer. Sessions A@232, B@232 (video-only, two network
  paths) and C@95 (muxed with audio, android_vr client) all produce this list.
- `mpegts/tokyo-4612030-itag95-muxed.mpegts` and `mpegts/tokyo-4612030-itag232-video.mpegts` are real segment sq
  4612030 of that window from two renditions: the PAT and PMT packets, then a contiguous run of three whole video PES
  (packets 2999–3100 of the muxed segment, which interleave audio, and 2993–3082 of the video-only one). Both give the
  same video payload. They are too short to decode (no SPS/PPS): the payload definition never decodes.

Changing an existing vector is a protocol change: it invalidates commitments, evidence roots or spec hashes.
