#!/usr/bin/env bash
# The repo's full gate: vectors, Rust (fmt, clippy, SBF builds, LiteSVM and unit tests), TypeScript (types, tests),
# dependency pins.
# Every workstream runs this before asking for review.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

step() { echo; echo "== $*"; }
step "golden vectors match the reference implementation"; python3 -I vectors/reference.py --check
step "rust fmt";    cargo fmt --all --check
step "rust clippy"; cargo clippy --workspace --all-targets -- -D warnings
step "program fixtures"; bun scripts/fetch-programs.ts
# Every program (a cdylib crate under programs/; programs/pmamm-tests is not one) must build for SBPFv3 and yield its
# IDL (LiteSVM harnesses also rebuild what they load).
step "sbf builds";  for p in programs/*/; do
  if [[ -f "$p/Cargo.toml" ]] && grep -q '^crate-type = \[.*"cdylib"' "$p/Cargo.toml"; then scripts/build-sbf.sh "$(basename "$p")"; fi
done
# @parallax/chain's client is generated from these builds: its IDL copies must be exactly what they emit.
step "chain IDLs match the builds"; scripts/sync-chain-idl.sh --check
step "rust tests";  cargo test --workspace
step "ts format";   bunx prettier --check .
step "ts types";    bun run --filter '*' typecheck
step "ts tests";    bun run --filter '*' test
step "js deps";     bun scripts/check-deps.ts
echo; echo "check: all green"
