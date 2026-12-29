package api

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"testing/fstest"
	"testing/synctest"
	"time"

	"tsuguspeak/internal/media"
)

// Charge the aggregate in each direction, not each HTTP stream. Use virtual
// time here to keep scheduling and host load out of the throughput assertion.
func TestMediaBudgets(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := Server{limits: newMediaLimits(1000)}
		const streams = 4
		payload := bytes.Repeat([]byte("a"), 125000/streams)
		start := time.Now()
		var group sync.WaitGroup
		for range streams {
			group.Go(func() {
				w := httptest.NewRecorder()
				r := httptest.NewRequest(http.MethodGet, "/", nil)
				http.ServeContent(s.MediaDownload(w, r), r, "clip.opus", time.Time{}, bytes.NewReader(payload))
				if !bytes.Equal(w.Body.Bytes(), payload) {
					t.Error("incomplete download")
				}
			})
			group.Go(func() {
				w := httptest.NewRecorder()
				r := httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(payload))
				data, err := io.ReadAll(s.MediaUpload(w, r, int64(len(payload))))
				if err != nil || !bytes.Equal(data, payload) {
					t.Errorf("incomplete upload: %v", err)
				}
			})
		}
		synctest.Wait()
		if time.Since(start) != 0 {
			t.Fatal("unexpected time before peers blocked")
		}
		// Small sound effects and HEAD must not queue behind bulk transfers.
		for _, method := range []string{http.MethodHead, http.MethodGet} {
			r := httptest.NewRequest(method, "/", nil)
			w := httptest.NewRecorder()
			http.ServeContent(s.MediaDownload(w, r), r, "clip.opus", time.Time{}, bytes.NewReader(payload[:4000]))
			if w.Code != 200 || !time.Now().Equal(start) {
				t.Fatalf("%s blocked by other transfers", method)
			}
		}
		group.Wait()
		if elapsed := time.Since(start); elapsed < 940*time.Millisecond || elapsed > time.Second {
			t.Fatalf("125 kB per direction at 1 Mbps took %v", elapsed)
		}
	})
}

func TestMediaCancellationAndBypass(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		payload := make([]byte, 64<<10)
		start := time.Now()
		s := Server{limits: newMediaLimits(1)}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var group sync.WaitGroup
		for range 2 {
			group.Go(func() {
				r := httptest.NewRequestWithContext(ctx, "GET", "/", nil)
				if _, err := s.MediaDownload(httptest.NewRecorder(), r).Write(payload); !errors.Is(err, context.Canceled) {
					t.Errorf("download cancellation: %v", err)
				}
			})
		}
		synctest.Wait()
		cancel()
		group.Wait()
		if !time.Now().Equal(start) {
			t.Fatal("cancellation waited for bandwidth")
		}
		unlimited := Server{limits: newMediaLimits(0)}
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/", bytes.NewReader(payload))
		var tooLarge *http.MaxBytesError
		if _, err := io.ReadAll(unlimited.MediaUpload(w, r, 32768)); !errors.As(err, &tooLarge) {
			t.Fatalf("lost maximum size: %v", err)
		}
		n, err := unlimited.MediaDownload(w, httptest.NewRequest("GET", "/", nil)).Write(payload)
		if err != nil || n != len(payload) || !time.Now().Equal(start) {
			t.Fatalf("unlimited download: %d, %v", n, err)
		}
	})
}

type stubMedia struct{ media.Backend }

func (stubMedia) ServeHTTP(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }

func TestStaticAssetsBypassMediaLimit(t *testing.T) {
	dist := fstest.MapFS{
		"index.html":          {Data: []byte("<!doctype html>")},
		"tsuguspeak-144.png":  {Data: bytes.Repeat([]byte("i"), 32<<10)},
		"assets/core-test.js": {Data: bytes.Repeat([]byte("x"), 256<<10)},
	}
	h := (Server{Media: stubMedia{}}).Handler(dist)
	start := time.Now()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/assets/core-test.js", nil))
	if w.Code != http.StatusOK || w.Body.Len() != 256<<10 {
		t.Fatalf("unexpected asset response: %d len=%d", w.Code, w.Body.Len())
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("hashed asset was throttled: %v", elapsed)
	}
	if got := w.Header().Get("Cache-Control"); got != "public, max-age=31536000, immutable" {
		t.Fatalf("unexpected asset Cache-Control: %q", got)
	}
	icon := httptest.NewRecorder()
	h.ServeHTTP(icon, httptest.NewRequest(http.MethodGet, "/tsuguspeak-144.png", nil))
	if icon.Code != http.StatusOK || icon.Header().Get("Cache-Control") != "public, max-age=604800" {
		t.Fatalf("unexpected icon response: %d Cache-Control=%q", icon.Code, icon.Header().Get("Cache-Control"))
	}
	miss := httptest.NewRecorder()
	h.ServeHTTP(miss, httptest.NewRequest(http.MethodGet, "/assets/missing.js", nil))
	if miss.Code != http.StatusNotFound || miss.Header().Get("Cache-Control") != "" {
		t.Fatalf("unexpected missing asset response: %d Cache-Control=%q", miss.Code, miss.Header().Get("Cache-Control"))
	}
	root := httptest.NewRecorder()
	h.ServeHTTP(root, httptest.NewRequest(http.MethodGet, "/", nil))
	if got := root.Header().Get("Cache-Control"); got != "no-cache" {
		t.Fatalf("unexpected index Cache-Control: %q", got)
	}
}
