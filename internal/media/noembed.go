//go:build !embed_livekit

package media

import "errors"

func bundledBinary(string) (string, error) {
	return "", errors.New("no bundled LiveKit: use --livekit-bin, --livekit-mode external|disabled, or build with -tags embed_livekit")
}
