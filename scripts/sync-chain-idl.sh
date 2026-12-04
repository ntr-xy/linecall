#!/usr/bin/env bash
# The one route by which @parallax/chain's IDL copies are produced and checked.
#
#   scripts/sync-chain-idl.sh           # build every client program (build-sbf.sh) and copy its IDL and types
#   scripts/sync-chain-idl.sh --check   # compare the copies with the current build output (check.sh, after its builds)
#
# The copies live in packages/chain/idl/<lib>.{json,ts}, byte for byte what build-sbf.sh writes to
# <target>/idl/<lib>.json and <target>/types/<lib>.ts.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="${CARGO_TARGET_DIR:-$ROOT/target}"
DEST="$ROOT/packages/chain/idl"
PROGRAMS=(oracle pmamm)

case "${1:-}" in
  "")
    for p in "${PROGRAMS[@]}"; do
      "$ROOT/scripts/build-sbf.sh" "$p"
      cp "$TARGET/idl/$p.json" "$DEST/$p.json"
      cp "$TARGET/types/$p.ts" "$DEST/$p.ts"
    done
    echo "sync-chain-idl: copied ${PROGRAMS[*]} into packages/chain/idl"
    ;;
  --check)
    for p in "${PROGRAMS[@]}"; do
      cmp "$TARGET/idl/$p.json" "$DEST/$p.json"
      cmp "$TARGET/types/$p.ts" "$DEST/$p.ts"
    done
    echo "sync-chain-idl: packages/chain/idl matches the builds"
    ;;
  *)
    echo "usage: $0 [--check]" >&2
    exit 2
    ;;
esac
