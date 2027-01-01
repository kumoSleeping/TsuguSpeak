#!/usr/bin/env bash
# Rebuild the standalone RNNoise little model with Zig 0.14.1.
# Pinned past v0.2: the v0.2 weights let keyboard and mouse clicks through.
# Vite uses the checked-in module directly. This is not part of the app build.
set -euo pipefail
out=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cd "$dir"
git init -q
git fetch -q --depth 1 https://github.com/xiph/rnnoise.git 70f1d256acd4b34a572f999a05c87bf00b67730d
git checkout -q FETCH_HEAD
curl -fsSL https://media.xiph.org/rnnoise/models/rnnoise_data-0a8755f8e2d834eff6a54714ecc7d75f9932e845df35f8b59bc52a7cfe6e8b37.tar.gz -o model.tar.gz
echo "0a8755f8e2d834eff6a54714ecc7d75f9932e845df35f8b59bc52a7cfe6e8b37  model.tar.gz" | sha256sum -c -
tar xzf model.tar.gz src/rnnoise_data_little.{h,c}
cp src/rnnoise_data_little.h src/rnnoise_data.h
# v0.2's generic vector backend calls OPUS_CLEAR from an absent Opus header.
printf '#include "common.h"\n#define OPUS_CLEAR RNN_CLEAR\n' >src/os_support.h
cat >bridge.c <<'C'
#include "denoise.c"

static DenoiseState state;
static float pcm[FRAME_SIZE];

float *init(void) {
    memset(pcm, 0, sizeof(pcm));
    return rnnoise_init(&state, NULL) == 0 ? pcm : NULL;
}

float process(void) {
    return rnnoise_process_frame(&state, pcm, pcm);
}

int strcmp(const char *a, const char *b) {
    while (*a && *a == *b) { a++; b++; }
    return (unsigned char)*a - (unsigned char)*b;
}
C
mkdir obj
for src in bridge.c src/{rnn,pitch,kiss_fft,celt_lpc,nnet,nnet_default,parse_lpcnet_weights,rnnoise_data_little,rnnoise_tables}.c; do
    zig cc -target wasm32-wasi -mcpu=baseline+bulk_memory -D_GNU_SOURCE -DNDEBUG -DDISABLE_DEBUG_FLOAT \
        -O3 -flto -fno-math-errno -Isrc -Iinclude -c "$src" -o "obj/${src##*/}.o"
done
echo log10 >imports
zig wasm-ld --no-entry --allow-undefined-file=imports --strip-all --export=init --export=process \
    --export-memory -z stack-size=131072 --initial-memory=2097152 --max-memory=2097152 obj/*.o -o rnnoise.wasm
# Ship the notices inside the actual downloaded asset, including file-specific terms.
python3 - <<'PY'
from pathlib import Path
import re

def block(data):
    n = len(data)
    prefix = bytearray()
    while n >= 128:
        prefix.append((n & 127) | 128)
        n >>= 7
    prefix.append(n)
    return prefix + data

notices = [Path('COPYING').read_text()]
for path in sorted([*Path('src').glob('*.[ch]'), Path('include/rnnoise.h')]):
    head = path.read_text(errors='replace')[:6000]
    match = re.match(r'\s*((?:/\*.*?\*/\s*)+)', head, re.S)
    if match and 'redistribution' in match[1].lower() and match[1] not in notices:
        notices.append(match[1])
with open('rnnoise.wasm', 'ab') as wasm:
    wasm.write(b'\0' + block(block(b'license') + '\n'.join(notices).encode()))
PY
cmp COPYING "$out/COPYING"
install -m 0644 rnnoise.wasm "$out/rnnoise.wasm"
