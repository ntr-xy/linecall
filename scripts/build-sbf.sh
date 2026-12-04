#!/usr/bin/env bash
# Build one on-chain program for devnet (SBPFv3) and generate its IDL. This is the only supported build route:
# cargo-build-sbf from the pinned Agave release plus `anchor idl build` (`anchor build` is not used).
#
#   scripts/build-sbf.sh <name>    # programs/<name> -> target/deploy/<lib>.so, target/idl/<lib>.json, target/types/<lib>.ts
#
# Everything goes under the cargo target dir in effect ($CARGO_TARGET_DIR, default target/), as for cargo itself.
#
# Program keypairs live outside every checkout, in $PARALLAX_KEYS_DIR (default: .keys/ of the main checkout, which
# worktrees share; gitignored). When <name>-keypair.json is there, it is installed as target/deploy/<lib>-keypair.json
# after checking it matches the program's declare_id!, so a default `solana program deploy` uses the real program key
# and never the throwaway one cargo-build-sbf generates when that file is missing.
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
# The target dir as an absolute path, exported, before any cargo or anchor command: a relative CARGO_TARGET_DIR is
# relative to the caller, while the commands below run from the program's directory and from $ROOT.
TARGET="${CARGO_TARGET_DIR:-$ROOT/target}"
mkdir -p "$TARGET"
TARGET="$(cd "$TARGET" && pwd)"
export CARGO_TARGET_DIR="$TARGET"

# The crate's library name (snake_case), which names the .so and the IDL.
LIB="$(cd "$PROGRAM_DIR" && cargo metadata --no-deps --format-version 1 \
  | bun -e 'const m = JSON.parse(await Bun.stdin.text());
            const p = m.packages.find((p) => p.manifest_path === process.argv[1]);
            if (!p) throw new Error("no package at " + process.argv[1]);
            console.log(p.targets.find((t) => t.kind.includes("cdylib")).name)' "$PROGRAM_DIR/Cargo.toml")"

# Created before anchor runs: anchor-cli treats a target dir without deploy/ as an initial build and runs
# `keys sync`, rewriting every program's declare_id! and Anchor.toml to freshly generated keys.
mkdir -p "$TARGET/deploy" "$TARGET/idl" "$TARGET/types"

if [[ -n "${PARALLAX_KEYS_DIR:-}" ]]; then
  KEYS_DIR="$PARALLAX_KEYS_DIR"
else
  KEYS_DIR="$(dirname "$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)")/.keys"
fi
KEYPAIR="$KEYS_DIR/$1-keypair.json"
if [[ -f "$KEYPAIR" ]]; then
  KEY_ID="$("$ROOT/.tools/bin/solana-keygen" pubkey "$KEYPAIR")"
  DECLARED_ID="$(sed -n 's/^declare_id!("\([1-9A-HJ-NP-Za-km-z]*\)");$/\1/p' "$PROGRAM_DIR/src/lib.rs")"
  [[ "$KEY_ID" == "$DECLARED_ID" ]] || {
    echo "build-sbf: $KEYPAIR is $KEY_ID but programs/$1 declares ${DECLARED_ID:-no id}" >&2
    exit 1
  }
  install -m 600 "$KEYPAIR" "$TARGET/deploy/$LIB-keypair.json"
fi
"$ROOT/.tools/bin/cargo-build-sbf" \
  --manifest-path "$PROGRAM_DIR/Cargo.toml" \
  --arch "$SBF_ARCH" \
  --tools-version "$PLATFORM_TOOLS_VERSION" \
  --sbf-out-dir "$TARGET/deploy"

# Program ids are source, never build output: fail if anchor-cli touched any of them.
ids() { cat "$ROOT/Anchor.toml" "$ROOT"/programs/*/src/lib.rs | shasum -a 256; }
IDS_BEFORE="$(ids)"
(cd "$ROOT" && "$ROOT/.tools/bin/anchor" idl build -p "$LIB" --out "$TARGET/idl/$LIB.json" --out-ts "$TARGET/types/$LIB.ts")
[[ "$(ids)" == "$IDS_BEFORE" ]] || {
  echo "build-sbf: anchor idl build rewrote Anchor.toml or a program's source (program ids?); restore them" >&2
  exit 1
}
echo "build-sbf: $TARGET/deploy/$LIB.so $TARGET/idl/$LIB.json $TARGET/types/$LIB.ts"
