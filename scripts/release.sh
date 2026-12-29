#!/bin/sh
# scripts/release.sh <server|linux|windows|darwin|finish|validate> <tag> [output]
# Desktop builds produce both CPU variants unless DESKTOP_ARCH selects one.
set -eu
cd "$(dirname "$0")/.."
step=${1:?missing release step}
tag=${2:?missing release tag}
out=${3:-dist}
GO=${GO:-go}
TAR=${TAR:-tar}

fail() { echo "release: $*" >&2; exit 1; }

# Accept stable and prerelease tags that the server's updater can compare.
case $tag in *[!a-zA-Z0-9.-]*) fail "invalid version tag" ;; esac
printf '%s\n' "$tag" | grep -Eq '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$' ||
    fail "expected v1.2.3 or v1.2.3-rc.1"
if [ "$step" = validate ]; then exit 0; fi

mkdir -p "$out"
out=$(cd "$out" && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

server() {
    commit=${GITHUB_SHA:-$(git rev-parse HEAD)}
    case $commit in *[!0-9a-f]*|'') fail "invalid commit" ;; esac
    commit=$(printf '%.12s' "$commit")
    # make release includes the frozen web install, type check, Vite build
    # and verified download of the embedded LiveKit binary.
    make release GO="$GO" VERSION="$tag" COMMIT="$commit" OUT="$stage/tsuguspeak"
    [ -s web/dist/index.html ] || fail "missing built web client"
    [ "$("$stage/tsuguspeak" --version)" = "tsuguspeak $tag $commit" ] ||
        fail "server reported a different version"
    "$TAR" --owner=0 --group=0 --numeric-owner -C "$stage" \
        -czf "$out/tsuguspeak-linux-amd64.tar.gz" tsuguspeak
}

desktop() {
    os=$1
    flags="-s -w -X github.com/egoist/mygo.production=1 -X tsuguspeak/desktop/internal/client.Version=$tag"
    case $os in
        windows) bin=TsuguSpeak.exe; flags="$flags -H=windowsgui" ;;
        darwin)  bin=TsuguSpeak ;;
        linux)   bin=tsuguspeak-desktop ;;
    esac
    case ${DESKTOP_ARCH:-} in
        "") set -- amd64 arm64 ;;
        amd64|arm64) set -- "$DESKTOP_ARCH" ;;
        *) fail "unsupported desktop architecture" ;;
    esac
    for arch do
        asset="$out/tsuguspeak-app-$os-$arch"
        echo "Building $os/$arch"
        (cd desktop && CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" "$GO" build \
            -trimpath -ldflags "$flags" -o "$stage/$bin" ./cmd/tsuguspeak-desktop)
        case $os in
            windows)
                # Keep the installed process name stable for the proxy rules.
                (cd "$stage" && python3 -m zipfile -c "$asset.zip" "$bin") ;;
            linux)
                "$TAR" --owner=0 --group=0 --numeric-owner -C "$stage" \
                    -czf "$asset.tar.gz" "$bin" ;;
            darwin)
                if [ "${COMPILE_ONLY:-0}" = 1 ]; then continue; fi
                scripts/app-bundle.sh "$tag" "$arch" "$stage/$bin" "$asset.zip" ;;
        esac
    done
}

finish() {
    cd "$out"
    set -- tsuguspeak-linux-amd64.tar.gz
    for arch in amd64 arm64; do
        set -- "$@" "tsuguspeak-app-darwin-$arch.zip" \
            "tsuguspeak-app-linux-$arch.tar.gz" "tsuguspeak-app-windows-$arch.zip"
    done
    for file do
        [ -s "$file" ] || fail "missing $file"
        case $file in
            *-windows-*.zip)
                unzip -tq "$file" >/dev/null
                unzip -Z1 "$file" | grep -Fxq 'TsuguSpeak.exe' ;;
            *-darwin-*.zip)
                unzip -tq "$file" >/dev/null
                unzip -Z1 "$file" | grep -Fxq 'TsuguSpeak.app/Contents/MacOS/TsuguSpeak'
                unzip -Z1 "$file" | grep -Fxq 'TsuguSpeak.app/Contents/Resources/icon.icns' ;;
            *-app-linux-*.tar.gz)
                "$TAR" -tzf "$file" | grep -Fxq 'tsuguspeak-desktop' ;;
            *) "$TAR" -tzf "$file" >/dev/null ;;
        esac
    done
    # Probe what the updater will actually extract, including the tag.
    "$TAR" -xzf "$1" -C "$stage" tsuguspeak
    "$stage/tsuguspeak" --version | grep -Fq "tsuguspeak $tag " ||
        fail "server archive does not match release"
    "$TAR" -xzf tsuguspeak-app-linux-amd64.tar.gz -C "$stage" tsuguspeak-desktop
    [ "$("$stage/tsuguspeak-desktop" --version)" = "tsuguspeak-desktop $tag" ] ||
        fail "desktop archive does not match release"
    sha256sum "$@" > SHA256SUMS
    sha256sum -c SHA256SUMS
}

case $step in
    server) server ;;
    linux|windows|darwin) desktop "$step" ;;
    finish) finish ;;
    *) fail "unknown release step" ;;
esac
