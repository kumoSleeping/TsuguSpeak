package client

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

const recentLimit = 8

var errAddress = errors.New("请输入服务器地址，例如 https://voice.example.com")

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

func check(ctx context.Context, origin string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+"/_ir/health", nil)
	if err != nil {
		return err
	}
	c := http.Client{Timeout: 6 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	res, err := c.Do(req)
	if err != nil {
		return errors.New("无法连接，请检查服务器地址或网络")
	}
	defer res.Body.Close()
	var health struct{ OK bool }
	b, err := io.ReadAll(io.LimitReader(res.Body, 4097))
	if res.StatusCode != http.StatusOK || err != nil || len(b) > 4096 || json.Unmarshal(b, &health) != nil || !health.OK {
		return errors.New("服务器未就绪，请检查地址和协议")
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
			if len(b.list) == recentLimit {
				break
			}
		}
	}
	return b, nil
}

func (b *bookmarks) update(origin string, keep bool) error {
	next := slices.DeleteFunc(slices.Clone(b.list), func(s string) bool { return s == origin })
	if keep {
		next = append([]string{origin}, next...)
		next = next[:min(len(next), recentLimit)]
	}
	if slices.Equal(b.list, next) {
		return nil
	}
	f, err := os.CreateTemp(filepath.Dir(b.file), ".servers-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(next)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = os.Rename(f.Name(), b.file); err != nil {
		return err
	}
	b.list = next
	return nil
}
