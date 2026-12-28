#!/bin/sh
# Create one signed app. Linux CI uses rcodesign, local macOS builds use Apple tools.
set -eu
tag=${1:?missing tag}
arch=${2:?missing architecture}
binary=${3:?missing executable}
output=${4:?missing destination}
case "$arch" in
    amd64|arm64) ;;
    *) echo "Invalid macOS architecture" >&2; exit 1 ;;
esac
version=${tag#v}
version=${version%%-*}
case "$version" in *[!0-9.]*|'') echo "Invalid bundle version" >&2; exit 1 ;; esac
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
app="$dir/TsuguSpeak.app"
exe="$app/Contents/MacOS/TsuguSpeak"
plist="$app/Contents/Info.plist"
mkdir -p "$app/Contents/MacOS"
install -m 755 "$binary" "$exe"
"${GO:-go}" version -m "$exe" > "$dir/build"
grep -Fq "GOARCH=$arch" "$dir/build"
grep -Fq 'GOOS=darwin' "$dir/build"
grep -Fq 'CGO_ENABLED=0' "$dir/build"
python3 - "$plist" "$version" "${GITHUB_RUN_NUMBER:-1}" <<'PY'
import plistlib
import sys

with open("desktop/cmd/tsuguspeak-desktop/Info.plist", "rb") as template:
    info = plistlib.load(template)
info["CFBundleShortVersionString"] = sys.argv[2]
info["CFBundleVersion"] = sys.argv[3]
with open(sys.argv[1], "wb") as output:
    plistlib.dump(info, output)
PY

if [ "$(uname -s)" = Darwin ]; then
    codesign --force --deep -s - "$app"
    codesign --verify --deep --strict "$app"
    ditto -c -k --keepParent "$app" "$dir/app.zip"
    ditto -x -k "$dir/app.zip" "$dir/check"
    codesign --verify --deep --strict "$dir/check/TsuguSpeak.app"
else
    rcodesign -C /dev/null sign "$app"
    (cd "$dir" && python3 -m zipfile -c app.zip TsuguSpeak.app)
    unzip -q "$dir/app.zip" -d "$dir/check"
    diff -r "$app" "$dir/check/TsuguSpeak.app"
    python3 scripts/verify-adhoc.py "$dir/check/TsuguSpeak.app"
fi
test -x "$dir/check/TsuguSpeak.app/Contents/MacOS/TsuguSpeak"
mv "$dir/app.zip" "$output"
