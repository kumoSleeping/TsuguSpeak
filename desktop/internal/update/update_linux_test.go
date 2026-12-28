package update

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// Exercise the public release contract against an installed copy. Neither a
// broken download nor a mislabeled executable may replace the old version.
func TestDesktopRelease(t *testing.T) {
	archive := func(version string) []byte {
		t.Helper()
		var b bytes.Buffer
		gz := gzip.NewWriter(&b)
		w := tar.NewWriter(gz)
		data := []byte("#!/bin/sh\n[ \"$1\" = --version ] && echo tsuguspeak-desktop " + version + "\n")
		if err := w.WriteHeader(&tar.Header{Name: "tsuguspeak-desktop", Mode: 0755, Size: int64(len(data))}); err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(data); err != nil {
			t.Fatal(err)
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		if err := gz.Close(); err != nil {
			t.Fatal(err)
		}
		return b.Bytes()
	}
	good := archive("v1.10.0")
	for _, tc := range []struct {
		name              string
		file, checksumFor []byte
		want              error
	}{
		{"bad checksum", good, nil, ErrChecksum},
		{"broken gzip", good[:len(good)-4], good[:len(good)-4], ErrArchive},
		{"wrong build", archive("v1.9.0"), archive("v1.9.0"), ErrArchive},
		{"upgrade", good, good, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			exe := filepath.Join(t.TempDir(), "installed")
			if err := os.WriteFile(exe, []byte("original"), 0755); err != nil {
				t.Fatal(err)
			}
			mux := http.NewServeMux()
			mux.HandleFunc("GET /latest", func(w http.ResponseWriter, r *http.Request) {
				fmt.Fprintf(w, `{"tag_name":"v1.10.0","assets":[{"name":"%s","browser_download_url":"http://%s/package"},{"name":"SHA256SUMS","browser_download_url":"http://%s/sums"}]}`, filename(), r.Host, r.Host)
			})
			mux.HandleFunc("GET /sums", func(w http.ResponseWriter, _ *http.Request) {
				fmt.Fprintf(w, "%x  %s\n", sha256.Sum256(tc.checksumFor), filename())
			})
			mux.HandleFunc("GET /package", func(w http.ResponseWriter, _ *http.Request) { w.Write(tc.file) })
			s := httptest.NewServer(mux)
			defer s.Close()
			check := func(version string) *Release {
				t.Helper()
				r, err := Check(t.Context(), s.Client().Transport, s.URL+"/latest", version)
				if err != nil {
					t.Fatal(err)
				}
				return r
			}
			if check("v1.10.0") != nil || check("v2.0.0") != nil {
				t.Fatal("offered reinstall or downgrade")
			}
			r := check("v1.9.0")
			if r == nil {
				t.Fatal("no update offered")
			}
			unchanged := func() {
				t.Helper()
				b, err := os.ReadFile(exe)
				if err != nil || string(b) != "original" {
					t.Fatal("installed copy changed")
				}
			}
			p, err := r.Prepare(t.Context(), s.Client().Transport, exe, nil)
			unchanged()
			if err == nil {
				defer p.Close()
				err = p.Install(t.Context())
			}
			if !errors.Is(err, tc.want) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
			if err != nil {
				unchanged()
				return
			}
			if b, err := os.ReadFile(exe); err != nil || !bytes.Contains(b, []byte(r.Tag)) {
				t.Fatal("new version missing")
			}
		})
	}
}
