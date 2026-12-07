#!/usr/bin/env bash
# Install the project-local toolchain into .tools/ (gitignored) and verify every pin in scripts/toolchain.env.
# Idempotent: an installed tool is kept if it reports the pinned version. Everything downloaded is sha256-checked.
#
#   scripts/install-toolchain.sh             everything: build, deploy and run
#   scripts/install-toolchain.sh --runtime   only what the running services need (the engine's yt-dlp and deno),
#                                            for a checkout that only runs them (product/ops deploys one)
#
# Afterwards .tools/bin holds: yt-dlp, deno, and unless --runtime: solana, solana-keygen, solana-test-validator,
# cargo-build-sbf, anchor.
set -euo pipefail

case "${1:-}" in
  "") RUNTIME_ONLY=0 ;;
  --runtime) RUNTIME_ONLY=1 ;;
  *) echo "install-toolchain: unknown argument $1 (usage: install-toolchain.sh [--runtime])" >&2; exit 2 ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=toolchain.env
source "$ROOT/scripts/toolchain.env"
TOOLS="$ROOT/.tools"
BIN="$TOOLS/bin"
mkdir -p "$BIN"

die() { echo "install-toolchain: $*" >&2; exit 1; }
say() { echo "install-toolchain: $*"; }

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) TRIPLE=aarch64_apple_darwin ;;
  Linux-x86_64) TRIPLE=x86_64_unknown_linux_gnu ;;
  *) die "unsupported platform $(uname -s)-$(uname -m) (pins exist for darwin-arm64 and linux-x86_64)" ;;
esac
DASHED="${TRIPLE//_/-}" # aarch64-apple-darwin

pin() { local v="$1_SHA256_$TRIPLE"; [[ -n "${!v:-}" ]] || die "no $1 checksum for $TRIPLE in toolchain.env"; echo "${!v}"; }

sha256_of() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# fetch <url> <sha256> <dest>: download to a temp file, verify, then move into place.
fetch() {
  local tmp; tmp="$(mktemp "$TOOLS/.dl.XXXXXX")"
  curl -fsSL --retry 3 -o "$tmp" "$1" || { rm -f "$tmp"; die "download failed: $1"; }
  local got; got="$(sha256_of "$tmp")"
  [[ "$got" == "$2" ]] || { rm -f "$tmp"; die "checksum mismatch for $1: got $got, want $2"; }
  mv "$tmp" "$3"
}

# Relative links, so .tools stays valid wherever the checkout (or a worktree sharing it) lives.
link() { ln -sfn "../${1#"$TOOLS/"}" "$BIN/$(basename "$1")"; }

if [[ $RUNTIME_ONLY == 0 ]]; then
# --- Agave (solana CLI, cargo-build-sbf) -------------------------------------------------------------------------
AGAVE_DIR="$TOOLS/agave-$AGAVE_VERSION"
if ! "$AGAVE_DIR/bin/solana" --version 2>/dev/null | grep -q "solana-cli $AGAVE_VERSION "; then
  say "installing Agave $AGAVE_VERSION"
  rm -rf "$AGAVE_DIR" "$TOOLS/.agave-extract"
  fetch "https://github.com/anza-xyz/agave/releases/download/v$AGAVE_VERSION/solana-release-$DASHED.tar.bz2" \
    "$(pin AGAVE)" "$TOOLS/agave.tar.bz2"
  mkdir -p "$TOOLS/.agave-extract"
  tar xjf "$TOOLS/agave.tar.bz2" -C "$TOOLS/.agave-extract"
  mv "$TOOLS/.agave-extract/solana-release" "$AGAVE_DIR"
  rm -rf "$TOOLS/.agave-extract" "$TOOLS/agave.tar.bz2"
fi
for t in solana solana-keygen solana-test-validator cargo-build-sbf; do link "$AGAVE_DIR/bin/$t"; done

# --- Anchor CLI (IDL generation only) ---------------------------------------------------------------------------
ANCHOR_DIR="$TOOLS/anchor-$ANCHOR_CLI_VERSION"
if ! "$ANCHOR_DIR/bin/anchor" --version 2>/dev/null | grep -qx "anchor-cli $ANCHOR_CLI_VERSION"; then
  say "building anchor-cli $ANCHOR_CLI_VERSION (several minutes)"
  # Built with the repo's pinned Rust (rust-toolchain.toml), from the crates.io lockfile.
  (cd "$ROOT" && cargo install anchor-cli --version "=$ANCHOR_CLI_VERSION" --locked --root "$ANCHOR_DIR")
fi
link "$ANCHOR_DIR/bin/anchor"
fi

# --- yt-dlp + deno ------------------------------------------------------------------------------------------------
YTDLP_DIR="$TOOLS/yt-dlp-$YTDLP_VERSION"
if [[ "$("$YTDLP_DIR/yt-dlp" --version 2>/dev/null)" != "$YTDLP_VERSION" ]]; then
  say "installing yt-dlp $YTDLP_VERSION"
  case "$TRIPLE" in aarch64_apple_darwin) asset=yt-dlp_macos ;; x86_64_unknown_linux_gnu) asset=yt-dlp_linux ;; esac
  rm -rf "$YTDLP_DIR" && mkdir -p "$YTDLP_DIR"
  fetch "https://github.com/yt-dlp/yt-dlp/releases/download/$YTDLP_VERSION/$asset" "$(pin YTDLP)" "$YTDLP_DIR/yt-dlp"
  chmod +x "$YTDLP_DIR/yt-dlp"
fi
link "$YTDLP_DIR/yt-dlp"

DENO_DIR="$TOOLS/deno-$DENO_VERSION"
if ! "$DENO_DIR/deno" --version 2>/dev/null | grep -q "^deno $DENO_VERSION "; then
  say "installing deno $DENO_VERSION"
  rm -rf "$DENO_DIR" && mkdir -p "$DENO_DIR"
  fetch "https://github.com/denoland/deno/releases/download/v$DENO_VERSION/deno-$DASHED.zip" "$(pin DENO)" "$DENO_DIR/deno.zip"
  unzip -q "$DENO_DIR/deno.zip" -d "$DENO_DIR" && rm "$DENO_DIR/deno.zip"
  [[ "$(sha256_of "$DENO_DIR/deno")" == "$(pin DENO_BIN)" ]] || die "deno binary does not match DENO_BIN_SHA256_$TRIPLE"
fi
link "$DENO_DIR/deno"

# --- Verify everything, including what the system provides --------------------------------------------------------
fail=0
check() { # check <name> <actual> <expected-pattern>
  if [[ "$2" =~ $3 ]]; then say "ok  $1: $2"; else echo "install-toolchain: BAD $1: '$2' does not match '$3'" >&2; fail=1; fi
}
if [[ $RUNTIME_ONLY == 0 ]]; then
  check solana "$("$BIN/solana" --version)" "^solana-cli $AGAVE_VERSION "
  check cargo-build-sbf "$("$BIN/cargo-build-sbf" --version | tr '\n' ' ')" "Default platform-tools: $PLATFORM_TOOLS_VERSION"
  check anchor "$("$BIN/anchor" --version)" "^anchor-cli $ANCHOR_CLI_VERSION$"
fi
check yt-dlp "$("$BIN/yt-dlp" --version)" "^$YTDLP_VERSION$"
check deno "$("$BIN/deno" --version | head -1)" "^deno $DENO_VERSION "
check bun "$(bun --version 2>/dev/null || echo missing)" "^$BUN_VERSION$"
check ffmpeg "$(ffmpeg -version 2>/dev/null | head -1 || echo missing)" "^ffmpeg version ${FFMPEG_SERIES//./\\.}(\\.[0-9]+)? "
if [[ $RUNTIME_ONLY == 0 ]]; then
  check uv "$(uv --version 2>/dev/null || echo missing)" "^uv $UV_VERSION "
  check rustc "$(cd "$ROOT" && rustc --version)" "^rustc $(sed -n 's/^channel = "\(.*\)"/\1/p' "$ROOT/rust-toolchain.toml") "
fi
[[ $fail == 0 ]] || die "toolchain does not match scripts/toolchain.env"
say "toolchain ready in $BIN"
