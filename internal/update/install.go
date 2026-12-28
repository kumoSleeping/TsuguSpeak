package update

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const maxBinary = 512 << 20

func (u *Updater) install(ctx context.Context, m Manifest) error {
	a := m.asset()
	want, err := hex.DecodeString(strings.TrimPrefix(a.SHA256, "sha256:"))
	if err != nil || len(want) != sha256.Size {
		return errors.New("missing or invalid SHA-256")
	}
	if a.Size < 0 || a.Size > maxBinary {
		return errors.New("invalid binary size")
	}
	resp, err := u.get(ctx, a.URL, "application/octet-stream")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if a.Size == 0 {
		a.Size = max(0, resp.ContentLength)
	}
	if a.Size > maxBinary {
		return errors.New("binary is too large")
	}
	u.set(func(s *State) { s.Phase = "downloading"; s.Size = a.Size; s.Got = 0 })

	dir := filepath.Dir(u.o.Exe)
	f, err := os.CreateTemp(dir, ".tsuguspeak-download-*")
	if err != nil {
		return errors.New("cannot stage update beside the executable")
	}
	defer os.Remove(f.Name())
	hash := sha256.New()
	p := &progress{u: u}
	n, err := io.Copy(io.MultiWriter(f, hash, p), io.LimitReader(resp.Body, maxBinary+1))
	closeErr := f.Close()
	if err != nil || closeErr != nil || n == 0 || n > maxBinary || a.Size > 0 && n != a.Size {
		return errors.New("incomplete or oversized update")
	}
	u.set(func(s *State) { s.Got = n; s.Size = n })
	if string(hash.Sum(nil)) != string(want) {
		return errors.New("SHA-256 mismatch")
	}

	staged := f.Name()
	parsed, _ := url.Parse(a.URL)
	if strings.HasSuffix(parsed.Path, ".tar.gz") || strings.HasSuffix(parsed.Path, ".tgz") {
		staged, err = unpack(staged, dir)
		if err != nil {
			return errors.New("invalid TsuguSpeak archive")
		}
		defer os.Remove(staged)
	}
	if err = os.Chmod(staged, 0755); err != nil {
		return errors.New("cannot mark update executable")
	}
	if err = probe(ctx, staged, m.Version); err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	if err = os.Rename(staged, u.o.Exe); err != nil {
		return errors.New("cannot replace running executable")
	}
	return nil
}

// Never unpack a release's paths. Only the named regular binary is needed.
func unpack(archive, dir string) (string, error) {
	f, err := os.Open(archive)
	if err != nil {
		return "", err
	}
	defer f.Close()
	z, err := gzip.NewReader(f)
	if err != nil {
		return "", err
	}
	defer z.Close()
	tarball := tar.NewReader(io.LimitReader(z, maxBinary+1))
	for {
		header, err := tarball.Next()
		if err != nil {
			return "", err
		}
		if header.Typeflag != tar.TypeReg || filepath.Base(header.Name) != "tsuguspeak" {
			continue
		}
		out, err := os.CreateTemp(dir, ".tsuguspeak-stage-*")
		if err != nil {
			return "", err
		}
		n, err := io.Copy(out, tarball)
		closeErr := out.Close()
		if err != nil || closeErr != nil || n != header.Size || n == 0 {
			os.Remove(out.Name())
			return "", errors.New("invalid binary in archive")
		}
		return out.Name(), nil
	}
}

func probe(ctx context.Context, path, want string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "--version")
	cmd.Env = []string{"PATH=/usr/bin:/bin"}
	out, err := cmd.Output()
	if err != nil {
		return errors.New("new binary failed --version")
	}
	for _, part := range strings.Fields(string(out)) {
		if strings.TrimPrefix(part, "v") == strings.TrimPrefix(want, "v") {
			return nil
		}
	}
	return errors.New("new binary reported a different version")
}

type progress struct {
	u    *Updater
	got  int64
	last time.Time
}

func (p *progress) Write(b []byte) (int, error) {
	p.got += int64(len(b))
	if time.Since(p.last) >= 200*time.Millisecond {
		p.last = time.Now()
		p.u.set(func(s *State) { s.Got = p.got })
	}
	return len(b), nil
}
