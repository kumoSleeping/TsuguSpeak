#!/bin/sh
# scripts/android.sh [v1.2.3] [dist]  (JDK 17, platforms;android-36, build-tools;36.0.0)
# For a release set TSUGUSPEAK_ANDROID_KEYSTORE, TSUGUSPEAK_ANDROID_KEY_ALIAS
# and TSUGUSPEAK_ANDROID_KEYSTORE_PASSWORD. Unsupplied keys make a separate test app.
set -eu
cd "$(dirname "$0")/.."
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?set ANDROID_HOME to the Android SDK}}
tools=$sdk/build-tools/36.0.0
platform=$sdk/platforms/android-36/android.jar
[ -z "${JAVA_HOME:-}" ] || export PATH="$JAVA_HOME/bin:$PATH"
if [ ! -x "$tools/d8" ] || [ ! -f "$platform" ]; then
    echo "Install platforms;android-36 and build-tools;36.0.0" >&2
    exit 1
fi
version=${1:-0.1.0}
version=${version#v}
code=$(python3 - "$version" <<'PY'
import os, re, sys
tag = re.fullmatch(r"(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:-[0-9A-Za-z.-]+)?", sys.argv[1])
if not tag:
    sys.exit("Expected v1.2.3 or v1.2.3-rc.1")
major, minor, patch = map(int, tag.groups())
code = int(os.getenv("TSUGUSPEAK_ANDROID_VERSION_CODE", major*1000000 + minor*1000 + patch))
if not 0 < code <= 2100000000:
    sys.exit("Invalid Android version code")
print(code)
PY
)
out=${2:-dist}
mkdir -p "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/gen" "$work/classes" "$work/dex"
store=${TSUGUSPEAK_ANDROID_KEYSTORE:-}
if [ -n "$store" ]; then
    alias_name=${TSUGUSPEAK_ANDROID_KEY_ALIAS:?missing key alias}
    : "${TSUGUSPEAK_ANDROID_KEYSTORE_PASSWORD:?missing keystore password}"
    apk=tsuguspeak-app-android.apk
    set --
else
    apk=tsuguspeak-app-android-debug.apk
    set -- --rename-manifest-package app.tsuguspeak.mobile.debug
    alias_name=androiddebugkey
    dir=${ANDROID_USER_HOME:-"$HOME/.android"}/tsuguspeak
    mkdir -p "$dir"
    store=$dir/debug.p12
    export TSUGUSPEAK_ANDROID_KEYSTORE_PASSWORD=android
    if [ ! -f "$store" ]; then
        (umask 077
         keytool -genkeypair -keystore "$store" -storetype PKCS12 -alias "$alias_name" \
             -storepass:env TSUGUSPEAK_ANDROID_KEYSTORE_PASSWORD -keyalg RSA -keysize 2048 \
             -validity 10000 -dname "CN=TsuguSpeak Local Test")
    fi
fi
"$tools/aapt2" compile --dir android/res -o "$work/resources.zip"
"$tools/aapt2" link -I "$platform" --manifest android/AndroidManifest.xml \
    --min-sdk-version 26 --target-sdk-version 36 --version-name "$version" --version-code "$code" \
    --java "$work/gen" "$@" -o "$work/base.apk" "$work/resources.zip"
javac -encoding UTF-8 --release 8 -classpath "$platform" -d "$work/classes" \
    android/src/app/tsuguspeak/mobile/*.java "$work/gen"/app/tsuguspeak/mobile/R.java
jar --create --file "$work/client.jar" -C "$work/classes" .
"$tools/d8" --release --min-api 26 --lib "$platform" --output "$work/dex" "$work/client.jar"
python3 - "$work/base.apk" "$work/dex/classes.dex" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "a") as apk:
    apk.write(sys.argv[2], "classes.dex", zipfile.ZIP_DEFLATED)
PY
"$tools/zipalign" -f -p 4 "$work/base.apk" "$work/aligned.apk"
export TSUGUSPEAK_ANDROID_KEY_PASSWORD="${TSUGUSPEAK_ANDROID_KEY_PASSWORD:-$TSUGUSPEAK_ANDROID_KEYSTORE_PASSWORD}"
"$tools/apksigner" sign --ks "$store" --ks-key-alias "$alias_name" \
    --ks-pass env:TSUGUSPEAK_ANDROID_KEYSTORE_PASSWORD --key-pass env:TSUGUSPEAK_ANDROID_KEY_PASSWORD \
    --v4-signing-enabled false --out "$work/$apk" "$work/aligned.apk"
"$tools/apksigner" verify --verbose "$work/$apk"
"$tools/zipalign" -c 4 "$work/$apk"
mv "$work/$apk" "$out/$apk"
echo "$out/$apk ($version)"
