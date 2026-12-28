package update_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"tsuguspeak/internal/update"
)

func TestApplyOnlyAfterVerification(t *testing.T) {
	const okScript = "#!/bin/sh\n[ \"$1\" = --version ] || exit 2\necho 'tsuguspeak 1.2.0 test'\n"
	for _, tc := range []struct{ name, script, fail string }{
		{"digest", okScript, "SHA-256"},
		{"probe", "#!/bin/sh\nexit 1\n", "--version"},
		{"different version", "#!/bin/sh\necho 'tsuguspeak 11.2.0 test'\n", "different version"},
		{"install", okScript, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := t.TempDir()
			exe := filepath.Join(d, "tsuguspeak")
			if err := os.WriteFile(exe, []byte("original"), 0755); err != nil {
				t.Fatal(err)
			}
			original, err := os.Open(exe)
			if err != nil {
				t.Fatal(err)
			}
			defer original.Close()
			sum := fmt.Sprintf("%x", sha256.Sum256([]byte(tc.script)))
			if tc.name == "digest" {
				sum = strings.Repeat("0", 64)
			}
			var downloads atomic.Int32
			src := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/bin" {
					downloads.Add(1)
					w.Write([]byte(tc.script))
					return
				}
				json.NewEncoder(w).Encode(update.Manifest{Version: "v1.2.0", Notes: "release notes",
					Platforms: map[string]update.Asset{runtime.GOOS + "-" + runtime.GOARCH: {URL: "http://" + r.Host + "/bin", SHA256: sum, Size: int64(len(tc.script))}}})
			}))
			defer src.Close()
			restarts := 0
			progress := false
			u, err := update.New(update.Options{Source: src.URL, Exe: exe, Restart: func() error {
				b, err := os.ReadFile(exe)
				if err != nil || string(b) != tc.script {
					t.Fatal("restart before replacement")
				}
				restarts++
				return nil
			}, Publish: func(s update.State) {
				if s.Phase == "downloading" && s.Size > 0 && s.Got == s.Size {
					progress = true
				}
			}})
			if err != nil {
				t.Fatal(err)
			}
			s, err := u.Check(t.Context(), nil)
			if err != nil || !s.Available || s.CheckedAt == 0 || downloads.Load() != 0 {
				t.Fatalf("check: %+v %v", s, err)
			}
			s, err = u.Apply(t.Context(), false)
			b, readErr := os.ReadFile(exe)
			if readErr != nil || downloads.Load() != 1 {
				t.Fatalf("unexpected download: %v", readErr)
			}
			if tc.fail != "" {
				if err == nil || s.Phase != "failed" || !strings.Contains(s.Error, tc.fail) || string(b) != "original" || restarts != 0 {
					t.Fatalf("bad release: %+v %v", s, err)
				}
				return
			}
			oldInfo, _ := original.Stat()
			newInfo, _ := os.Stat(exe)
			if err != nil || s.Phase != "restarting" || !progress || restarts != 1 || string(b) != tc.script || os.SameFile(oldInfo, newInfo) {
				t.Fatalf("replacement: %+v %v", s, err)
			}
		})
	}
}

func TestGitHubChannelsAndArchive(t *testing.T) {
	name := "tsuguspeak-" + runtime.GOOS + "-" + runtime.GOARCH + ".tar.gz"
	script := []byte("#!/bin/sh\necho 'tsuguspeak 1.1.0-beta.2'\n")
	var body bytes.Buffer
	gz := gzip.NewWriter(&body)
	tw := tar.NewWriter(gz)
	if err := tw.WriteHeader(&tar.Header{Name: "bin/tsuguspeak", Typeflag: tar.TypeReg, Size: int64(len(script))}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(script); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		root := "http://" + r.Host
		assets := []map[string]string{{"name": name, "browser_download_url": root + "/release.tar.gz"}, {"name": "SHA256SUMS", "browser_download_url": root + "/sums"}}
		switch r.URL.Path {
		case "/repos/test/project/releases/latest":
			json.NewEncoder(w).Encode(map[string]any{"tag_name": "v1.0.0", "assets": assets})
		case "/repos/test/project/releases":
			json.NewEncoder(w).Encode([]map[string]any{{"draft": true, "tag_name": "v1.2.0"}, {"prerelease": true, "tag_name": "v1.1.0-beta.2", "assets": assets}})
		case "/sums":
			fmt.Fprintf(w, "%x  %s\n", sha256.Sum256(body.Bytes()), name)
		case "/release.tar.gz":
			w.Write(body.Bytes())
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	dir := t.TempDir()
	opts := update.Options{Exe: filepath.Join(dir, "bin"), Source: "github:test/project", GitHubAPI: server.URL, BetaPath: filepath.Join(dir, "beta"), Restart: func() error { return nil }}
	u, err := update.New(opts)
	if err != nil || calls.Load() != 0 {
		t.Fatalf("initialization: %v", err)
	}
	if s, err := u.Check(t.Context(), nil); err != nil || s.Latest != "v1.0.0" || s.Beta {
		t.Fatalf("stable: %+v %v", s, err)
	}
	beta := true
	if s, err := u.Check(t.Context(), &beta); err != nil || s.Latest != "v1.1.0-beta.2" || !s.Beta {
		t.Fatalf("beta: %+v %v", s, err)
	}
	u, err = update.New(opts)
	if err != nil || !u.State().Beta {
		t.Fatal("beta setting was not restored")
	}
	if _, err = u.Apply(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(opts.Exe)
	if err != nil || !bytes.Equal(got, script) {
		t.Fatalf("archive: %v", err)
	}
}
