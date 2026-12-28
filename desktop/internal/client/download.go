package client

import (
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"time"

	"github.com/egoist/mygo"
)

var savedImage = mygo.NewEvent[string]("image-saved")

func imageURL(origin, raw string) bool {
	if !sameOrigin(origin, raw) {
		return false
	}
	u, _ := url.Parse(raw)
	if path.Clean(u.Path) != u.Path || u.RawPath != "" {
		return false
	}
	for _, pattern := range []string{"/v1/internal/voice.images/*/*", "/v1/internal/users/*/avatar", "/v1/internal/face"} {
		if match, _ := path.Match(pattern, u.Path); match {
			return true
		}
	}
	return false
}

func (d *desktop) downloads(v *mygo.WebView, origin string) {
	p := v.Page()
	busy := false
	p.OnWillDownload(func(e *mygo.DownloadEvent) {
		e.PreventDefault()
		if busy || d.shown != v || !sameOrigin(origin, p.URL()) || !imageURL(origin, e.URL) {
			return
		}
		busy = true
		raw, direct := e.URL, d.status.Network.Direct
		go func() {
			dir, err := mygo.App.Path(mygo.PathDownloads)
			if err == nil {
				err = saveImage(origin, raw, dir, transportFor(direct), mygo.Cookies.List)
			}
			message := "图片已保存至下载文件夹"
			if err != nil {
				message = "图片保存失败，请重试"
			}
			mygo.RunOnMain(func() {
				busy = false
				if !d.quitting && d.pages[origin] == v && !v.IsDestroyed() {
					_ = savedImage.EmitPage(p, message)
				}
			})
		}()
	})
}

const imageLimit = 5 << 20

func saveImage(origin, raw, dir string, transport http.RoundTripper, list func(mygo.CookieFilter) ([]mygo.Cookie, error)) error {
	if !imageURL(origin, raw) {
		return errAddress
	}
	req, err := http.NewRequest(http.MethodGet, raw, nil)
	if err != nil {
		return err
	}
	// Keep the session in the native client. Use the WebView's own URL
	// filtering, including HttpOnly, path and Secure cookie rules.
	cookies, err := list(mygo.CookieFilter{URL: raw})
	if err != nil {
		return err
	}
	for _, c := range cookies {
		if c.Name == "tsuguspeak_sid" || c.Name == "__Host-tsuguspeak" {
			req.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
		}
	}
	client := http.Client{Transport: transport, Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.ContentLength > imageLimit {
		return errors.New("image unavailable")
	}
	kind, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	ext := map[string]string{"image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/png": ".png"}[kind]
	if err != nil || ext == "" {
		return errors.New("unsupported image")
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, imageLimit+1))
	if err != nil || len(data) > imageLimit || http.DetectContentType(data) != kind {
		return errors.New("invalid image")
	}
	if err = os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	// Exclusive creation avoids collisions and ignores untrusted filenames.
	f, err := os.CreateTemp(dir, "TsuguSpeak-*"+ext)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(f.Name())
	}
	return err
}
