#!/usr/bin/env bash
# Build one on-chain program for devnet (SBPFv3) and generate its IDL. This is the only supported build route:
# cargo-build-sbf from the pinned Agave release plus `anchor idl build` (`anchor build` is not used).
#
#   scripts/build-sbf.sh <name>    # programs/<name> -> target/deploy/<lib>.so, target/idl/<lib>.json, target/types/<lib>.ts
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=toolchain.env
source "$ROOT/scripts/toolchain.env"
# Toolchains come from rust-toolchain.toml (host) and the pinned platform tools (SBF). An inherited RUSTUP_TOOLCHAIN
# (set when this runs under cargo, e.g. from a test harness) breaks the `+toolchain` selection anchor-cli makes.
unset RUSTUP_TOOLCHAIN
[[ $# -eq 1 ]] || { echo "usage: $0 <program name under programs/>" >&2; exit 2; }
PROGRAM_DIR="$ROOT/programs/$1"
[[ -f "$PROGRAM_DIR/Cargo.toml" ]] || { echo "build-sbf: no program at $PROGRAM_DIR" >&2; exit 2; }
[[ -x "$ROOT/.tools/bin/cargo-build-sbf" ]] || { echo "build-sbf: run scripts/install-toolchain.sh first" >&2; exit 1; }

# The crate's library name (snake_case), which names the .so and the IDL.
LIB="$(cd "$PROGRAM_DIR" && cargo metadata --no-deps --format-version 1 \
  | bun -e 'const m = JSON.parse(await Bun.stdin.text());
            const p = m.packages.find((p) => p.manifest_path === process.argv[1]);
            if (!p) throw new Error("no package at " + process.argv[1]);
            console.log(p.targets.find((t) => t.kind.includes("cdylib")).name)' "$PROGRAM_DIR/Cargo.toml")"

mkdir -p "$ROOT/target/deploy" "$ROOT/target/idl" "$ROOT/target/types"
"$ROOT/.tools/bin/cargo-build-sbf" \
  --manifest-path "$PROGRAM_DIR/Cargo.toml" \
  --arch "$SBF_ARCH" \
  --tools-version "$PLATFORM_TOOLS_VERSION" \
  --sbf-out-dir "$ROOT/target/deploy"

(cd "$ROOT" && "$ROOT/.tools/bin/anchor" idl build -p "$LIB" --out "$ROOT/target/idl/$LIB.json" --out-ts "$ROOT/target/types/$LIB.ts")
echo "build-sbf: target/deploy/$LIB.so target/idl/$LIB.json target/types/$LIB.ts"
