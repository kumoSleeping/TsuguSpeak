package media

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"tsuguspeak/internal/config"
	"tsuguspeak/internal/fault"
)

const HookPath = "/v1/internal/livekit.webhook"

type EmbeddedLiveKit struct {
	ExternalLiveKit
	Config config.Config
	proxy  http.Handler
	cancel context.CancelFunc
	done   chan struct{}
}

func atomicWrite(path string, mode os.FileMode, write func(io.Writer) error) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".livekit-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = write(f); err == nil {
		err = f.Chmod(mode)
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}

// Use JSON, a YAML subset, to preserve generated keys across restarts and port changes.
func (l *EmbeddedLiveKit) configure(path string) error {
	c := l.Config
	for _, port := range []int{c.Port, c.TCP, c.UDP} {
		if port < 1 || port > 65535 {
			return errors.New("invalid LiveKit port")
		}
	}
	if c.Port == c.TCP {
		return errors.New("LiveKit signaling and RTC TCP ports must differ")
	}
	b, err := os.ReadFile(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		l.Key = "API" + rand.Text()
		l.Secret = rand.Text() + rand.Text()
	case err != nil:
		return err
	default:
		var saved struct{ Keys map[string]string }
		if json.Unmarshal(b, &saved) != nil || len(saved.Keys) != 1 {
			return errors.New("invalid livekit.yaml keys")
		}
		for key, secret := range saved.Keys {
			l.Key, l.Secret = key, secret
		}
		if l.Key == "" || len(l.Secret) < 32 {
			return errors.New("invalid LiveKit credentials")
		}
	}
	host, port, err := net.SplitHostPort(c.Listen)
	if err != nil {
		return err
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	hook := "http://" + net.JoinHostPort(host, port) + HookPath
	cfg := map[string]any{
		"port": c.Port, "bind_addresses": []string{"127.0.0.1"},
		"rtc":     map[string]any{"tcp_port": c.TCP, "udp_port": c.UDP, "enable_loopback_candidate": true},
		"keys":    map[string]string{l.Key: l.Secret},
		"webhook": map[string]any{"api_key": l.Key, "urls": []string{hook}},
		"logging": map[string]any{"level": "warn"},
	}
	l.URL = c.PublicURL
	l.API = fmt.Sprintf("http://127.0.0.1:%d", c.Port)
	return atomicWrite(path, 0600, func(w io.Writer) error { return json.NewEncoder(w).Encode(cfg) })
}

func (l *EmbeddedLiveKit) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/livekit" && r.URL.Path != "/livekit/" && r.URL.Path != "/livekit/rtc" && !strings.HasPrefix(r.URL.Path, "/livekit/rtc/") {
		fault.Write(w, fault.NotFound)
		return
	}
	l.proxy.ServeHTTP(w, r)
}

func (l *EmbeddedLiveKit) Start(parent context.Context) error {
	c := l.Config
	bin := c.Bin
	if bin == "" {
		var err error
		bin, err = bundledBinary(c.DataDir)
		if err != nil {
			return err
		}
	}
	path := filepath.Join(c.DataDir, "livekit.yaml")
	if err := l.configure(path); err != nil {
		return err
	}
	target, err := url.Parse(l.API)
	if err != nil {
		return err
	}
	l.proxy = http.StripPrefix("/livekit", &httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(target)
			p.Out.Header.Del("Cookie")
			p.SetXForwarded()
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { fault.Write(w, fault.Unavailable) },
	})
	probe, err := net.Listen("tcp", target.Host)
	if err != nil {
		return fmt.Errorf("LiveKit signaling port in use: %w", err)
	}
	probe.Close()
	ctx, cancel := context.WithCancel(parent)
	l.cancel = cancel
	l.done = make(chan struct{})
	start := func() (*exec.Cmd, error) {
		cmd := exec.CommandContext(ctx, bin, "--config", path)
		cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
		cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
		cmd.WaitDelay = 4 * time.Second
		return cmd, cmd.Start()
	}
	cmd, err := start()
	if err != nil {
		cancel()
		return err
	}
	go func() {
		defer close(l.done)
		for {
			if err == nil {
				err = cmd.Wait()
			}
			if ctx.Err() != nil {
				return
			}
			slog.Error("LiveKit exited, restarting", "error", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(2 * time.Second):
				cmd, err = start()
			}
		}
	}()
	ready, stop := context.WithTimeout(ctx, 12*time.Second)
	defer stop()
	for {
		conn, err := (&net.Dialer{}).DialContext(ready, "tcp", target.Host)
		if err == nil {
			conn.Close()
			return nil
		}
		select {
		case <-ready.Done():
			l.Close()
			return fmt.Errorf("LiveKit startup: %w", ready.Err())
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func (l *EmbeddedLiveKit) Close() {
	if l.cancel != nil {
		l.cancel()
		<-l.done
	}
}
