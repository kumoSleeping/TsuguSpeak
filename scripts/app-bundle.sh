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
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
install -m 644 desktop/cmd/tsuguspeak-desktop/icon.icns "$app/Contents/Resources/icon.icns"
install -m 755 "$binary" "$exe"
"${GO:-go}" version -m "$exe" > "$dir/build"
grep -Fq "GOARCH=$arch" "$dir/build"
grep -Fq 'GOOS=darwin' "$dir/build"
grep -Fq 'CGO_ENABLED=0' "$dir/build"
sed "s/@VERSION@/$version/g" desktop/cmd/tsuguspeak-desktop/Info.plist > "$plist"

if [ "$(uname -s)" = Darwin ]; then
    codesign --force --deep -s - "$app"
    codesign --verify --deep --strict "$app"
    ditto -c -k --norsrc --keepParent "$app" "$dir/app.zip"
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
