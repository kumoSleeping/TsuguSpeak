package client

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo"
)

// The web lightbox supplies no filename. Only the signed-in origin may
// receive the session, and a rejected response must leave no saved file.
func TestSaveChatImage(t *testing.T) {
	images := map[string]string{
		"png":  "\x89PNG\r\n\x1a\n",
		"jpg":  "\xff\xd8\xff\xe0",
		"webp": "RIFF\x00\x00\x00\x00WEBPVP8 ",
		"gif":  "GIF89a",
	}
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("followed external URL") }))
	defer other.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "tsuguspeak_sid=demo" {
			w.WriteHeader(401)
			return
		}
		switch name := filepath.Base(r.URL.Path); name {
		case "redirect":
			http.Redirect(w, r, other.URL, 302)
		case "login":
			w.Header().Set("Content-Type", "image/png")
			w.Write([]byte("<html>"))
		default:
			content := []byte(images[name])
			w.Header().Set("Content-Type", http.DetectContentType(content))
			w.Write(content)
		}
	}))
	defer server.Close()
	for _, ext := range []string{"png", "jpg", "webp", "gif", "redirect", "login", "external"} {
		t.Run(ext, func(t *testing.T) {
			dir := t.TempDir()
			raw := server.URL + "/v1/internal/voice.images/ch_one/" + ext
			if ext == "external" {
				raw = other.URL + "/v1/internal/voice.images/ch_one/id"
			}
			err := saveImage(server.URL, raw, dir, server.Client().Transport, func(f mygo.CookieFilter) ([]mygo.Cookie, error) {
				if f.URL != raw || ext == "external" {
					t.Fatal("cookie scope")
				}
				return []mygo.Cookie{{Name: "tsuguspeak_sid", Value: "demo", HTTPOnly: true}, {Name: "other", Value: "ignored"}}, nil
			})
			files, readErr := os.ReadDir(dir)
			if readErr != nil {
				t.Fatal(readErr)
			}
			data, valid := images[ext]
			if !valid {
				if err == nil || len(files) != 0 {
					t.Error("unexpected image saved")
				}
				return
			}
			if err != nil || len(files) != 1 || filepath.Ext(files[0].Name()) != "."+ext {
				t.Fatalf("saved %v, error %v", files, err)
			}
			if b, err := os.ReadFile(filepath.Join(dir, files[0].Name())); err != nil || string(b) != data {
				t.Fatal("image content changed")
			}
		})
	}
}
