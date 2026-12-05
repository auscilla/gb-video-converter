#!/bin/bash
# Build the 16 KB bank-0 player stub (player.bin) from player.c with GBDK-2020.
# Usage: ./build.sh
# Override the toolchain with GBDK_PATH=/path/to/gbdk (must contain bin/lcc).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="$ROOT/../rom"
BUILD="$ROOT/build"
mkdir -p "$OUT_DIR" "$BUILD"

find_gbdk() {
  if [ -n "${GBDK_PATH:-}" ] && [ -x "${GBDK_PATH}/bin/lcc" ]; then
    echo "$GBDK_PATH"; return
  fi
  local c
  for c in \
    "$ROOT/../../player/gbdk-tool" \
    /workspace/gb-video/player/gbdk-tool \
    "$ROOT/gbdk" \
    /opt/gbdk \
    "$HOME/gbdk"
  do
    if [ -x "$c/bin/lcc" ]; then echo "$c"; return; fi
  done
  return 1
}

GBDK="$(find_gbdk)" || {
  echo "GBDK-2020 not found (need bin/lcc). Set GBDK_PATH to a GBDK-2020 install." >&2
  echo "A copy used to build this tree is at /workspace/gb-video/player/gbdk-tool" >&2
  exit 1
}

# lcc prepends $GBDKDIR to bin/... — the trailing slash is required.
export GBDKDIR="${GBDK%/}/"
export PATH="${GBDKDIR}bin:$PATH"
# MBC5, 64 KB placeholder (JS resizes and rewrites the header), CGB-compatible 0x80 in the stub.
# The converter overwrites title, CGB flag (0x80 for .gb, 0xC0 for .gbc), size byte, and checksums.
lcc -debug -Wm-yt0x19 -Wm-yo4 -Wm-yc -o "$BUILD/player.gb" "$ROOT/player.c"
python3 - << PY
from pathlib import Path
gb = Path("$BUILD/player.gb").read_bytes()
if len(gb) < 16384:
    raise SystemExit(f"player.gb too small: {len(gb)}")
# Nintendo logo must be present so the patched ROM boots.
if gb[0x104:0x108] != bytes.fromhex("ceed6666"):
    raise SystemExit("Nintendo logo missing from stub header")
Path("$OUT_DIR/player.bin").write_bytes(gb[:16384])
print(f"wrote $OUT_DIR/player.bin ({16384} bytes) from {len(gb)}-byte stub using GBDK at $GBDK")
PY
# Keep map/noi next to the source for tests that peek WRAM symbols.
for ext in map noi lst; do
  for cand in "$BUILD/player.$ext" "$PWD/player.$ext" "$ROOT/player.$ext"; do
    if [ -f "$cand" ]; then cp -f "$cand" "$ROOT/player.$ext"; break; fi
  done
done
ls -la "$OUT_DIR/player.bin" "$ROOT/player.c" "$ROOT"/player.{map,noi} "$BUILD"
