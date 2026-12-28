#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
dir=internal/media/assets
mkdir -p "$dir"
archive=$dir/livekit-1.14.1-linux-amd64.tar.gz
digest=29343c0fec9fd0ef87e68fd339eb7aae4b8c9c22217db7b5695bb0290f91eb54
verify() {
    printf '%s  %s\n' "$digest" "$1" | sha256sum -c -
}
if [ -f "$archive" ] && verify "$archive"; then
    exit 0
fi
tmp=$(mktemp "$dir/.livekit-XXXXXX")
trap 'rm -f "$tmp"' EXIT
curl -fSL --retry 3 -o "$tmp" https://github.com/livekit/livekit/releases/download/v1.14.1/livekit_1.14.1_linux_amd64.tar.gz
verify "$tmp"
mv "$tmp" "$archive"
