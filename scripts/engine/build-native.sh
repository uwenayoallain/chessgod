#!/bin/sh
# Build Stockfish 19 for the CPU this runs on.
#
#   sh scripts/engine/build-native.sh <output binary>
#
# The source is official Stockfish at the `sf_19` tag, the commit the browser's
# wasm build (@lichess-org/stockfish-web) is cut from; lichess's patch on top of
# it only changes how lines and the network get in and out. So this is the same
# search as the browser's, compiled with the instructions wasm cannot use
# (AVX2, AVX-512, BMI2) and profile-guided. Measured on an i7-1165G7 over ten
# library positions at depth 22: 910k nodes a second against the wasm build's
# 373k, with identical node counts, moves and scores. `native.mjs` holds every
# binary to that before it is given work.
#
# The binary only runs on CPUs with the features of the one that built it.
# Anywhere else it fails its proof and the crawler uses the wasm build.
set -eu

COMMIT=edb0d9db6731067ec50ce619ff372b463bc4dd5d
NET=nn-1a298aa575a0.nnue
SOURCE=https://github.com/official-stockfish/Stockfish.git

OUT=${1:?usage: build-native.sh <output binary>}
ARCH=${ARCH:-native}
COMP=${COMP:-gcc}
JOBS=${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)}
# A folder holding the network file, to save downloading 98MB of it again.
NET_DIR=${NET_DIR:-}

case "$OUT" in
  /*) ;;
  *) OUT="$(pwd)/$OUT" ;;
esac

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

git init -q "$WORK/stockfish"
cd "$WORK/stockfish"
git fetch -q --depth 1 "$SOURCE" "$COMMIT"
git checkout -q FETCH_HEAD
test "$(git rev-parse HEAD)" = "$COMMIT"

cd src
if [ -n "$NET_DIR" ] && [ -f "$NET_DIR/$NET" ]; then
  cp "$NET_DIR/$NET" "$NET"
fi

# The build checks the network's hash and downloads it when it is not there.
# profile-build compiles twice around a benchmark run: a few minutes of every
# core, so it runs behind everything else on the machine.
nice -n 19 make -j"$JOBS" profile-build ARCH="$ARCH" COMP="$COMP"
strip stockfish

mkdir -p "$(dirname "$OUT")"
cp stockfish "$OUT.part"
chmod 755 "$OUT.part"
mv "$OUT.part" "$OUT"
printf 'built %s\n' "$OUT"
