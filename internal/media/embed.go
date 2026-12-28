//go:build embed_livekit

package media

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"tsuguspeak/internal/atomicfile"
)

//go:embed assets/livekit-1.14.1-linux-amd64.tar.gz
var archive string

const archiveDigest = "29343c0fec9fd0ef87e68fd339eb7aae4b8c9c22217db7b5695bb0290f91eb54"
const binaryDigest = "30b02ec82410ea5d6149f3292f193bbb82d848e47d4b4ecb6e04c6830455af67"

func verified(r io.Reader, digest string) bool {
	h := sha256.New()
	_, err := io.Copy(h, r)
	return err == nil && fmt.Sprintf("%x", h.Sum(nil)) == digest
}

func bundledBinary(dir string) (string, error) {
	if runtime.GOOS != "linux" || runtime.GOARCH != "amd64" {
		return "", errors.New("bundled LiveKit requires linux/amd64")
	}
	if !verified(strings.NewReader(archive), archiveDigest) {
		return "", errors.New("invalid LiveKit archive checksum")
	}
	dir = filepath.Join(dir, "bin")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	path := filepath.Join(dir, "livekit-server-1.14.1")
	if f, err := os.Open(path); err == nil {
		ok := verified(f, binaryDigest)
		f.Close()
		if ok {
			return path, os.Chmod(path, 0700)
		}
	}
	zip, err := gzip.NewReader(strings.NewReader(archive))
	if err != nil {
		return "", err
	}
	defer zip.Close()
	tr := tar.NewReader(zip)
	for {
		hdr, err := tr.Next()
		if err != nil {
			return "", fmt.Errorf("read LiveKit executable: %w", err)
		}
		if hdr.Name != "livekit-server" || hdr.Typeflag != tar.TypeReg {
			continue
		}
		err = atomicfile.Write(path, 0700, func(w io.Writer) error {
			if !verified(io.TeeReader(tr, w), binaryDigest) {
				return errors.New("invalid LiveKit binary checksum")
			}
			return nil
		})
		return path, err
	}
}
