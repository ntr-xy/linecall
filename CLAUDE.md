# Working in this repository

Guidance for coding agents (Claude Code reads this file; `AGENTS.md` is a symlink to it) and for anyone new to the
code. The README says what the project is; [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) says how the pieces fit.

Linecall is the product name: prediction markets on live street cameras, on Solana devnet. The code's name is
`parallax` (repo, crates, `@parallax/*` packages, programs, CLIs). Text a player or visitor reads says "Linecall";
identifiers keep `parallax`.

## Map

| Path | What | Language |
|---|---|---|
| `programs/oracle`, `programs/pmamm` | Anchor programs: the oracle, and the adapter onto the upstream pm-AMM | Rust (SBPFv3) |
| `programs/pmamm-tests`, `programs/idls` | LiteSVM tests of the adapter against pinned binaries; pm-AMM's vendored IDL | Rust, JSON |
| `crates/parallax-core` | `no_std` shared contracts: hashes, commitments, evidence roots, Q48 LMSR | Rust |
| `packages/core` | TypeScript mirror of `parallax-core`; its index must stay browser-safe | TS |
| `packages/engine` | the counting engine and the `parallax` CLI | TS |
| `packages/chain` | typed program clients, decoding, builders, odds and schedule mirrors, RPC failover | TS |
| `operators/{verifier,keeper,admin}` | the processes and the custody tool that run a deployment | TS |
| `product/{web,api,ops}` | the Linecall sites, the indexer/API, the launchd service runner and watchdog | TS |
| `specs/`, `vectors/`, `models/` | content-addressed specs, golden vectors, the detector manifest | data |
| `scripts/` | toolchain install, SBF build, IDL sync, fetches, the full gate | sh, TS |

Every program, package, operator and product app has a README with its run and test commands.

## Commands

Bun 1.4.4 runs all TypeScript (no build step; `bun <file>.ts`). Rust is pinned by `rust-toolchain.toml`; the Solana
toolchain by `scripts/toolchain.env`, installed into `.tools/` by `scripts/install-toolchain.sh`.

```sh
scripts/check.sh                       # the full gate: run it before calling work done
bun install
bun run fetch-models                   # detector weights (sha256-checked) into models/
bun run fetch-programs                 # pinned upstream binaries for the LiteSVM tests

bun test                               # inside any package folder
bun run --filter '*' typecheck         # every workspace
cargo test -p <crate>                  # oracle, pmamm, pmamm-tests, parallax-core
cargo clippy --workspace --all-targets -- -D warnings
scripts/build-sbf.sh oracle|pmamm      # the only supported program build (never `anchor build`)
scripts/sync-chain-idl.sh              # after a program interface change: refresh packages/chain/idl/
bun run format                         # prettier (printWidth 120) and cargo fmt (max_width 120)
```

The gate also checks the golden vectors against `vectors/reference.py`, that the chain IDL copies match the builds,
and that exactly one copy of `@solana/web3.js` v1 and `@solana/spl-token` 0.4 is installed (`scripts/check-deps.ts`).

## Things that must not move or change by accident

- **Program source.** A program's built bytes embed its source paths and panic locations, and the deployed hashes are
  published in the README. Don't move `programs/` or `crates/`, and don't edit program source (comments included)
  unless the change is meant to ship in a new deploy. Stale paths in program comments are documented in
  `programs/pmamm/README.md` instead of fixed.
- **`packages/engine`'s path** is pinned by the sealed held-out lock (`packages/engine/calibration/specs.lock.json`
  and `packages/engine/handcounts/held-out.json`).
- **`specs/`** is the root of feeds' on-chain spec URIs, and each file is named by its own hash. Never edit one; add
  specs with `bun run parallax spec add`. Blobs in `specs/blobs/` are named by sha256.
- **`vectors/`** are written by `vectors/reference.py`, an independent implementation; never hand-edit them or
  regenerate them from the Rust or TS code (except `lmsr.json`, see `vectors/README.md`). Changing an existing vector
  is a protocol change.
- **Hashed or copied bytes** (listed in `.prettierignore` and `.gitattributes`): the chain IDL copies, the vendored
  pm-AMM IDL, calibration reports, hand counts. Don't reformat them; regenerate through the script that owns them.
- **Toolchain pins** live only in `scripts/toolchain.env`, `rust-toolchain.toml` and `package.json`.

## How to work here

- Fix causes, not symptoms: change the design that allowed a bug rather than adding a special case, a flag,
  duplicated logic, a swallowed error, or a test edited to pass.
- Money, custody, auth and routing paths (programs, `packages/chain` builders, keeper, verifier, admin, the API's
  drip, the web's transactions) get an independent review before merge.
- Keep READMEs and `docs/ARCHITECTURE.md` true when moving or renaming anything; the README's layout table and each
  folder's README are the map.
- Commits: Conventional Commits (`feat(keeper): ...`, `fix(web): ...`, `docs: ...`), small and focused, with a
  message that says what is now true.
- TypeScript is strict (`tsconfig.base.json`: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`); Rust passes
  clippy with `-D warnings`.

## Safety

- Never read, print, copy or commit keys or secrets: `.keys/`, `*-keypair.json`, `~/.config/solana/id.json`, `.env`.
  Public keys via `solana-keygen pubkey` are fine.
- Devnet transactions and program deploys need the maintainer's approval each time. `parallax-admin` plans by default
  and sends only with `--apply`.
- The live services run under launchd from a separate checkout pinned to one commit (`product/ops`). Editing this
  checkout never changes them; don't stop, restart or redeploy them unless asked.
- Never commit `notes/`, `spikes/` or `.claude/` (private working material, gitignored). Some spike output is sealed
  evaluation data: don't open it.
