#!/usr/bin/env bash
# Rebuild the standalone RNNoise v0.2 little model with Zig 0.14.1.
# Vite uses the checked-in module directly. This is not part of the app build.
set -euo pipefail
out=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cd "$dir"
git clone -q --depth 1 --branch v0.2 https://github.com/xiph/rnnoise.git .
test "$(git rev-parse HEAD)" = 904a876dce1f9ab8860c0a5000ed151f9f6eef58
curl -fsSL https://media.xiph.org/rnnoise/models/rnnoise_data-0b50c45.tar.gz -o model.tar.gz
echo "4ac81c5c0884ec4bd5907026aaae16209b7b76cd9d7f71af582094a2f98f4b43  model.tar.gz" | sha256sum -c -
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
    --export-memory -z stack-size=131072 --initial-memory=1310720 --max-memory=1310720 obj/*.o -o rnnoise.wasm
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
