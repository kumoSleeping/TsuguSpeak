#!/bin/sh
# Assemble a single-architecture app on macOS. Only the signed zip is shipped.
set -eu
tag=${1:?missing tag}
arch=${2:?missing architecture}
binary=${3:?missing executable}
output=${4:?missing destination}
case "$arch" in
    amd64) cpu=x86_64 ;;
    arm64) cpu=arm64 ;;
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
cp desktop/cmd/tsuguspeak-desktop/Info.plist "$plist"
install -m 755 "$binary" "$exe"
lipo "$exe" -verify_arch "$cpu"
plutil -replace CFBundleShortVersionString -string "$version" "$plist"
plutil -replace CFBundleVersion -string "${GITHUB_RUN_NUMBER:-1}" "$plist"
plutil -lint "$plist"
codesign --force --deep -s - "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --keepParent "$app" "$dir/app.zip"
ditto -x -k "$dir/app.zip" "$dir/check"
codesign --verify --deep --strict "$dir/check/TsuguSpeak.app"
mv "$dir/app.zip" "$output"
