// Package update installs desktop releases independently of the voice server.
package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
)

const (
	defaultRepo = "kumoSleeping/TsuguSpeak"
	maxArchive  = 64 << 20
)

var (
	repo        = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
	stable      = regexp.MustCompile(`^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
	errRelease  = errors.New("发行包信息不完整")
	ErrChecksum = errors.New("更新包校验失败")
	ErrArchive  = errors.New("更新包无效")
)

func endpoint(source string) string {
	source = strings.TrimSpace(source)
	if source == "" {
		source = defaultRepo
	}
	slug := strings.TrimPrefix(strings.TrimPrefix(source, "github:"), "https://github.com/")
	slug = strings.TrimSuffix(slug, "/")
	if repo.MatchString(slug) {
		return "https://api.github.com/repos/" + slug + "/releases/latest"
	}
	// A mirror can serve the same GitHub release JSON at a configured URL.
	return source
}

func allowed(u *url.URL) bool {
	if u == nil || u.User != nil || u.Hostname() == "" {
		return false
	}
	return u.Scheme == "https" || u.Scheme == "http" &&
		(u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1")
}

func get(ctx context.Context, transport http.RoundTripper, raw string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if err != nil || !allowed(req.URL) {
		return nil, errRelease
	}
	req.Header.Set("User-Agent", "TsuguSpeak-Desktop")
	c := &http.Client{Transport: transport, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) >= 10 || !allowed(r.URL) || via[0].URL.Scheme == "https" && r.URL.Scheme != "https" {
			return errRelease
		}
		return nil
	}}
	resp, err := c.Do(req)
	if err != nil {
		return nil, errors.New("无法连接更新源")
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("更新源返回 HTTP %d", resp.StatusCode)
	}
	return resp, nil
}

func read(ctx context.Context, transport http.RoundTripper, raw string, limit int64) ([]byte, error) {
	r, err := get(ctx, transport, raw)
	if err != nil {
		return nil, err
	}
	defer r.Body.Close()
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil, errRelease
	}
	return data, nil
}

// Only stable releases may replace a published build, never a local dev build.
func version(tag string) ([]uint64, bool) {
	m := stable.FindStringSubmatch(tag)
	if m == nil {
		return nil, false
	}
	var n []uint64
	for _, part := range m[1:] {
		v, err := strconv.ParseUint(part, 10, 64)
		if err != nil {
			return nil, false
		}
		n = append(n, v)
	}
	return n, true
}

func filename() string {
	ext := ".zip"
	if runtime.GOOS == "linux" {
		ext = ".tar.gz"
	}
	return "tsuguspeak-app-" + runtime.GOOS + "-" + runtime.GOARCH + ext
}

type Release struct {
	Tag  string
	url  string
	sum  [sha256.Size]byte
	size int64
}

// Check reads release metadata and pins the checksum before offering a download.
// A nil release means that the installed version is already current.
func Check(ctx context.Context, transport http.RoundTripper, source, current string) (*Release, error) {
	base, _, prerelease := strings.Cut(current, "-")
	installed, ok := version(base)
	if !ok {
		return nil, errors.New("开发版不支持更新")
	}
	raw, err := read(ctx, transport, endpoint(source), 2<<20)
	if err != nil {
		return nil, err
	}
	var latest struct {
		Tag               string `json:"tag_name"`
		Draft, Prerelease bool
		Assets            []struct {
			Name string
			URL  string `json:"browser_download_url"`
			Size int64
		}
	}
	if json.Unmarshal(raw, &latest) != nil || latest.Draft || latest.Prerelease {
		return nil, errRelease
	}
	next, ok := version(latest.Tag)
	if !ok {
		return nil, errRelease
	}
	if cmp := slices.Compare(next, installed); cmp < 0 || cmp == 0 && !prerelease {
		return nil, nil
	}
	r := &Release{Tag: latest.Tag}
	var sums string
	for _, a := range latest.Assets {
		switch a.Name {
		case filename():
			if r.url != "" {
				return nil, errRelease
			}
			r.url, r.size = a.URL, a.Size
		case "SHA256SUMS":
			if sums != "" {
				return nil, errRelease
			}
			sums = a.URL
		}
	}
	if r.url == "" || sums == "" || r.size < 0 || r.size > maxArchive {
		return nil, errRelease
	}
	raw, err = read(ctx, transport, sums, 128<<10)
	if err != nil {
		return nil, err
	}
	found := false
	for line := range strings.Lines(string(raw)) {
		f := strings.Fields(line)
		if len(f) != 2 || strings.TrimPrefix(f[1], "*") != filename() {
			continue
		}
		sum, err := hex.DecodeString(f[0])
		if found || err != nil || len(sum) != sha256.Size {
			return nil, ErrChecksum
		}
		copy(r.sum[:], sum)
		found = true
	}
	if !found {
		return nil, ErrChecksum
	}
	return r, nil
}
