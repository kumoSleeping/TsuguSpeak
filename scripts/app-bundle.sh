#!/bin/sh
# Create one signed app. TSUGUSPEAK_SIGN_PEM names TsuguSpeak's own certificate and key: signed with
# them every version is the same app to macOS, and keeps the microphone permission. Signed ad hoc, each
# build is another app, and the permission is asked for again.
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

if [ -n "${TSUGUSPEAK_SIGN_PEM:-}" ]; then
    rcodesign -C /dev/null sign --pem-file "$TSUGUSPEAK_SIGN_PEM" "$app"
    (cd "$dir" && python3 -m zipfile -c app.zip TsuguSpeak.app)
    unzip -q "$dir/app.zip" -d "$dir/check"
    diff -r "$app" "$dir/check/TsuguSpeak.app"
    python3 scripts/verify-app.py "$dir/check/TsuguSpeak.app" "$TSUGUSPEAK_SIGN_PEM"
elif [ "$(uname -s)" = Darwin ]; then
    echo "app-bundle: no TSUGUSPEAK_SIGN_PEM, macOS will ask for the microphone again" >&2
    codesign --force --deep -s - "$app"
    codesign --verify --deep --strict "$app"
    ditto -c -k --norsrc --keepParent "$app" "$dir/app.zip"
    ditto -x -k "$dir/app.zip" "$dir/check"
    codesign --verify --deep --strict "$dir/check/TsuguSpeak.app"
else
    echo "app-bundle: no TSUGUSPEAK_SIGN_PEM, macOS will ask for the microphone again" >&2
    rcodesign -C /dev/null sign "$app"
    (cd "$dir" && python3 -m zipfile -c app.zip TsuguSpeak.app)
    unzip -q "$dir/app.zip" -d "$dir/check"
    diff -r "$app" "$dir/check/TsuguSpeak.app"
    python3 scripts/verify-app.py "$dir/check/TsuguSpeak.app"
fi
test -x "$dir/check/TsuguSpeak.app/Contents/MacOS/TsuguSpeak"
mv "$dir/app.zip" "$output"
