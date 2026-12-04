#!/usr/bin/env bash
# Export YOLOX weights to ONNX with YOLOX's own tools/export_onnx.py at a pinned commit, under the toolchain pinned in
# pyproject.toml + uv.lock. The result has the official release's format: input "images" [1, 3, H, W] (BGR, 0..255),
# output "output" [1, N, 85] (raw head: box offsets, then sigmoided objectness and 80 class scores), opset 11,
# simplified by onnxsim. Two runs give byte-identical files (RESULTS.md), so a model is identified by its sha256.
#
#   models/export/export.sh <exp.py> <weights.pth> <out.onnx>
#
# scripts/fetch-models.ts is the caller: it verifies the weights' sha256 before and the output's after.
set -euo pipefail

YOLOX_REPO=https://github.com/Megvii-BaseDetection/YOLOX
YOLOX_COMMIT=6ddff4824372906469a7fae2dc3206c7aa4bbaee # main, 2025-06-08 (version 0.3.0 plus fixes)

[[ $# -eq 3 ]] || { echo "usage: $0 <exp.py> <weights.pth> <out.onnx>" >&2; exit 2; }
abs() { local dir; dir=$(cd "$(dirname "$1")" && pwd) || { echo "export.sh: no directory for $1" >&2; exit 2; }; echo "$dir/$(basename "$1")"; }
exp=$(abs "$1") || exit 2
weights=$(abs "$2") || exit 2
out=$(abs "$3") || exit 2
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# YOLOX source at the pinned commit; git checks the commit hash, so the cache is trusted once its HEAD matches.
src="$here/.cache/yolox-$YOLOX_COMMIT"
if [[ "$(git -C "$src" rev-parse HEAD 2>/dev/null)" != "$YOLOX_COMMIT" ]]; then
  rm -rf "$src" "$src.part"
  git init -q "$src.part"
  git -C "$src.part" fetch -q --depth 1 "$YOLOX_REPO" "$YOLOX_COMMIT"
  git -C "$src.part" sparse-checkout set yolox tools exps
  git -C "$src.part" -c advice.detachedHead=false checkout -q FETCH_HEAD
  [[ "$(git -C "$src.part" rev-parse HEAD)" == "$YOLOX_COMMIT" ]] || { echo "YOLOX checkout is not $YOLOX_COMMIT" >&2; exit 1; }
  mv "$src.part" "$src"
fi

cd "$here"
# The uv that resolved uv.lock; another version may pick a different python-build-standalone or resolution.
source "$here/../../scripts/toolchain.env"
[[ "$(uv --version | cut -d' ' -f2)" == "$UV_VERSION" ]] || { echo "export.sh: needs uv $UV_VERSION, have $(uv --version)" >&2; exit 1; }
PYTHONPATH="$src" uv run --locked --project "$here" python "$src/tools/export_onnx.py" \
  -f "$exp" -c "$weights" --output-name "$out"
