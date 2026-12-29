package client

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/netproxy"
)

var errAddress = errors.New("地址无效")

var loginToken = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// A pasted login link is its server's address with a one-time token behind it.
func loginLink(raw string) (server, token string) {
	server, token, ok := strings.Cut(strings.TrimSpace(raw), "#login=")
	if !ok || !loginToken.MatchString(token) {
		return raw, ""
	}
	return server, token
}

// The token stays in the fragment, which no request carries; bookmarks keep the origin alone.
func entry(origin, token string) string {
	if token == "" {
		return origin + "/"
	}
	return origin + "/#login=" + token
}

// A bookmark names the origin used by the web client for all of its API calls.
func address(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.ContainsAny(raw, "?#\\") {
		return "", errAddress
	}
	auto := !strings.Contains(raw, "://")
	if auto {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" ||
		u.User != nil || (u.Path != "" && u.Path != "/") || strings.HasSuffix(u.Host, ":") {
		return "", errAddress
	}
	host := strings.ToLower(u.Hostname())
	ip := net.ParseIP(host)
	if auto && (host == "localhost" || ip.IsLoopback()) {
		u.Scheme = "http"
	}
	if strings.Contains(host, ":") {
		if ip == nil {
			return "", errAddress
		}
		host = "[" + ip.String() + "]"
	}
	if p := u.Port(); p != "" {
		port, err := strconv.ParseUint(p, 10, 16)
		if err != nil || port == 0 {
			return "", errAddress
		}
		if !(port == 443 && u.Scheme == "https" || port == 80 && u.Scheme == "http") {
			host += ":" + strconv.Itoa(int(port))
		}
	}
	return u.Scheme + "://" + host, nil
}

var directHTTP = func() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.Proxy = nil
	return t
}()

func transportFor(direct bool) *http.Transport {
	if direct {
		return directHTTP
	}
	return netproxy.Transport()
}

func check(ctx context.Context, origin string, direct bool) error {
	c := http.Client{Transport: transportFor(direct), Timeout: 6 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+"/_ir/health", nil)
	if err != nil {
		return err
	}
	res, err := c.Do(req)
	if err != nil {
		return errors.New("无法连接服务器")
	}
	defer res.Body.Close()
	var health struct {
		OK      bool   `json:"ok"`
		Service string `json:"service"`
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, 4097))
	if res.StatusCode != http.StatusOK || err != nil || len(b) > 4096 || json.Unmarshal(b, &health) != nil || !health.OK {
		return errors.New("服务器未就绪")
	}
	if health.Service == "tsuguspeak" {
		return nil
	}
	if health.Service != "" {
		return errors.New("不是 TsuguSpeak 服务器")
	}
	// Fallback for older TsuguSpeak servers that return {"ok":true} without service;
	// rejects Iridium and other apps sharing the /_ir/health endpoint.
	pageReq, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+"/", nil)
	if err != nil {
		return err
	}
	pageRes, err := c.Do(pageReq)
	if err != nil {
		return errors.New("无法连接服务器")
	}
	defer pageRes.Body.Close()
	head, err := io.ReadAll(io.LimitReader(pageRes.Body, 4096))
	if pageRes.StatusCode != http.StatusOK || err != nil || !bytes.Contains(bytes.ToLower(head), []byte("<title>tsuguspeak</title>")) {
		return errors.New("不是 TsuguSpeak 服务器")
	}
	return nil
}

type bookmarks struct {
	file string
	list []string
}

func openBookmarks(dir string) (bookmarks, error) {
	b := bookmarks{file: filepath.Join(dir, "servers.json")}
	data, err := os.ReadFile(b.file)
	if errors.Is(err, os.ErrNotExist) {
		return b, nil
	}
	if err != nil {
		return b, err
	}
	var saved []string
	if err := json.Unmarshal(data, &saved); err != nil {
		return b, err
	}
	for _, raw := range saved {
		if origin, err := address(raw); err == nil && !slices.Contains(b.list, origin) {
			b.list = append(b.list, origin)
		}
	}
	return b, nil
}

func (b *bookmarks) update(origin string, keep bool) error {
	next := slices.DeleteFunc(slices.Clone(b.list), func(s string) bool { return s == origin })
	if keep {
		next = append([]string{origin}, next...)
	}
	if slices.Equal(b.list, next) {
		return nil
	}
	if err := saveJSON(b.file, next); err != nil {
		return err
	}
	b.list = next
	return nil
}

func saveJSON(path string, value any) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".config-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(value)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
