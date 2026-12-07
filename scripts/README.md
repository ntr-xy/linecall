# Scripts

Repo-wide tooling. Run from anywhere; each script finds the repo root itself.

| Script | What |
| --- | --- |
| [check.sh](check.sh) | the full gate (`bun run check`): vectors, Rust fmt and clippy, SBF builds, IDL copies, Rust and TS tests, prettier, types, dependency pins |
| [install-toolchain.sh](install-toolchain.sh) | installs the pinned Agave, anchor-cli, yt-dlp and deno into `.tools/` (sha256-checked) and checks bun, ffmpeg and rustc; `--runtime` for a checkout that only runs services |
| [toolchain.env](toolchain.env) | the single source of toolchain versions and checksums |
| [build-sbf.sh](build-sbf.sh) | `build-sbf.sh <program>`: the only supported program build (pinned `cargo-build-sbf --arch v3`, then `anchor idl build`) |
| [sync-chain-idl.sh](sync-chain-idl.sh) | copies each program's IDL and types into `packages/chain/idl/`; `--check` compares them (in the gate) |
| [fetch-models.ts](fetch-models.ts) | `bun run fetch-models`: the detector models in `models/manifest.json`, sha256-verified |
| [fetch-programs.ts](fetch-programs.ts) | `bun run fetch-programs`: the binaries `programs/pmamm-tests/pins.json` pins, from the local cache or devnet |
| [verify-programs.ts](verify-programs.ts) | `bun run verify-programs`: checks the devnet programs the adapter calls still run the pinned bytes (before a deploy) |
| [check-deps.ts](check-deps.ts) | `bun run check:deps`: exactly one installed copy of each pinned Solana JS package |
