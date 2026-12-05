# Parallax

A camera-count oracle and prediction markets on Solana devnet. Independent verifiers each count vehicles crossing a
line on a public live camera over a fixed window, commit and reveal their counts on-chain, and markets settle on the
agreed count. Anyone can rerun a reading with one command.

## Layout

| Path | What |
|---|---|
| `crates/parallax-core` | Rust, `no_std`: Q48 LMSR, commitment and evidence layouts, spec hash, reading status |
| `packages/core` | TypeScript mirror (`@parallax/core`): spec and reading schemas, JCS, hashes, MPEG-TS video payload |
| `packages/engine` | the reading engine and `parallax` CLI: segment sources, ffmpeg decode, YOLOX on ONNX Runtime, line crossing |
| `vectors/` | golden vectors both implementations must pass, written by an independent reference |
| `programs/` | Anchor programs (SBPFv3); `pmamm` is the pm-AMM adapter |
| `tests/` | workspace test crates; `tests/pmamm` runs the adapter in LiteSVM |
| `idls/` | vendored IDLs of programs we CPI (`pm_amm.json`, upstream bytes) |
| `fixtures/` | `programs.json`: sha256 of the devnet program binaries LiteSVM tests load; the binaries are fetched |
| `specs/` | content-addressed specs: `specs/<hash>.json`, blobs in `specs/blobs/<sha256>` |
| `models/` | detector manifest (`manifest.json`); model files are fetched, not committed |
| `scripts/` | toolchain install, SBF build, model fetch, the full check |

## Setup

```sh
scripts/install-toolchain.sh   # Agave 4.4.2, anchor-cli 1.2.2, yt-dlp, deno into .tools/; checks bun, ffmpeg, rustc
bun install
bun run fetch-models           # models in models/manifest.json, sha256-verified; exported ones need uv, git, network
bun run fetch-programs         # pinned program binaries (fixtures/programs.json) from the local sha256 cache; devnet on first use
scripts/check.sh               # vectors, fmt, clippy, Rust and TS tests, dependency pins
```

Before a deploy, `bun run verify-programs` checks that the devnet programs we CPI still run the pinned bytes (sha256
and deploy slot).

Programs build with `scripts/build-sbf.sh <name>` (pinned `cargo-build-sbf --arch v3`, then `anchor idl build`).

Read a window (one Reading as JSON on stdout, diagnostics on stderr):

```sh
bunx parallax read --spec specs/<hash>.json --start 2026-12-03T22:44:00Z --source youtube:<id>                  # from YouTube
bunx parallax read --spec specs/<hash>.json --start 2026-12-03T22:44:00Z --source youtube:<id> --segments <dir> # from a capture
bunx parallax spec add my-spec.json                                                       # -> specs/<hash>.json
```

The engine's golden tests need the captured windows they pin (segments are not committed):
`bun packages/engine/scripts/fixtures.ts materialize --from <dir with the captures>` copies them in, sha256-verified.

Verify a spec without any tooling:

```sh
(printf 'parallax/spec/v1\n'; cat specs/<hash>.json) | shasum -a 256
```
