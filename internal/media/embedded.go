package media

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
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
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"tsuguspeak/internal/atomicfile"
	"tsuguspeak/internal/config"
	"tsuguspeak/internal/fault"
)

const HookPath = "/v1/internal/livekit.webhook"

type engineState struct {
	PID        int    `json:"pid"`
	Bin        string `json:"bin"`
	ConfigHash string `json:"config_sha256"`
	Version    string `json:"engine_version"`
	Port       int    `json:"port"`
}

type EmbeddedLiveKit struct {
	signals signals
	ExternalLiveKit
	Config        config.Config
	proxy         http.Handler
	activePort    atomic.Int32
	mu            sync.Mutex
	desired       engineState
	process       *os.Process
	pending, keep bool
	occupied      func() bool
	changed       func(bool)
	cancel        context.CancelFunc
	done          chan struct{}
}

func (l *EmbeddedLiveKit) path(name string) string { return filepath.Join(l.Config.DataDir, name) }
func localAPI(port int) string                     { return fmt.Sprintf("http://127.0.0.1:%d", port) }

// The managed server continues using its old signaling port until a pending switch.
func (l *EmbeddedLiveKit) client() ExternalLiveKit {
	client := l.ExternalLiveKit
	client.API = localAPI(int(l.activePort.Load()))
	return client
}
func (l *EmbeddedLiveKit) Set(ctx context.Context, room, id string, perm Permission) error {
	return l.client().Set(ctx, room, id, perm)
}
func (l *EmbeddedLiveKit) Reconcile(ctx context.Context, lookup Lookup) error {
	return l.client().Reconcile(ctx, lookup)
}
func (l *EmbeddedLiveKit) Webhook(r *http.Request, lookup Lookup) error {
	return l.client().Webhook(r, lookup)
}

// JSON is a YAML subset. Keep the generated key pair through port and binary changes.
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
	rtc := map[string]any{"tcp_port": c.TCP, "udp_port": c.UDP}
	if c.NodeIP != "" {
		if net.ParseIP(c.NodeIP) == nil {
			return errors.New("invalid --livekit-node-ip")
		}
		rtc["node_ip"] = c.NodeIP
		rtc["use_external_ip"] = false
		rtc["stun_servers"] = []string{}
	} else {
		rtc["enable_loopback_candidate"] = true
	}
	cfg := map[string]any{
		"port": c.Port, "bind_addresses": []string{"127.0.0.1"},
		"rtc":     rtc,
		"keys":    map[string]string{l.Key: l.Secret},
		"webhook": map[string]any{"api_key": l.Key, "urls": []string{"http://" + net.JoinHostPort(host, port) + HookPath}},
		"logging": map[string]any{"level": "warn"},
	}
	l.URL = c.PublicURL
	l.API = localAPI(c.Port)
	l.desired.Port = c.Port
	b, err = json.Marshal(cfg)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	l.desired.ConfigHash = fmt.Sprintf("%x", sha256.Sum256(b))
	return atomicfile.Write(path, 0600, func(w io.Writer) error { _, err := w.Write(b); return err })
}

func (l *EmbeddedLiveKit) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/livekit" && r.URL.Path != "/livekit/" && r.URL.Path != "/livekit/rtc" && !strings.HasPrefix(r.URL.Path, "/livekit/rtc/") {
		fault.Write(w, fault.NotFound)
		return
	}
	l.signals.proxy(l.proxy, w, r)
}

func (l *EmbeddedLiveKit) Start(parent context.Context) error {
	bin := l.Config.Bin
	var err error
	if bin == "" {
		bin, err = bundledBinary(l.Config.DataDir)
		if err != nil {
			return err
		}
		l.desired.Version = strings.TrimPrefix(filepath.Base(bin), "livekit-server-")
	} else {
		bin, err = exec.LookPath(bin)
		if err != nil {
			return err
		}
		f, err := os.Open(bin)
		if err != nil {
			return err
		}
		hash := sha256.New()
		_, err = io.Copy(hash, f)
		f.Close()
		if err != nil {
			return err
		}
		l.desired.Version = fmt.Sprintf("sha256:%x", hash.Sum(nil))
	}
	l.desired.Bin, err = filepath.Abs(bin)
	if err != nil {
		return err
	}
	if err = l.configure(l.path("livekit.yaml")); err != nil {
		return err
	}
	l.proxy = http.StripPrefix("/livekit", &httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			target, _ := url.Parse(l.client().API)
			p.SetURL(target)
			p.Out.Header.Del("Cookie")
			p.SetXForwarded()
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { fault.Write(w, fault.Unavailable) },
	})
	if err = l.adopt(parent); err != nil {
		return err
	}
	l.signals.resume(int(l.activePort.Load()))
	if l.process == nil {
		if err = l.launch(parent); err != nil {
			return err
		}
	}
	ctx, cancel := context.WithCancel(parent)
	l.cancel = cancel
	l.done = make(chan struct{})
	go l.monitor(ctx)
	return nil
}

func (l *EmbeddedLiveKit) adopt(ctx context.Context) error {
	b, err := os.ReadFile(l.path("livekit.state.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var old engineState
	if json.Unmarshal(b, &old) != nil || old.PID <= 1 || old.Port < 1 || old.Port > 65535 {
		return errors.New("invalid LiveKit state")
	}
	p, err := os.FindProcess(old.PID)
	if err != nil {
		return err
	}
	if !alive(p) {
		p.Release()
		return nil
	}
	// A PID can have been reused. Check its executable and the authenticated local API before taking ownership.
	if !sameBinary(old) {
		p.Release()
		return nil
	}
	l.activePort.Store(int32(old.Port))
	if _, err = l.client().rooms(ctx); err != nil {
		p.Release()
		return fmt.Errorf("cannot authenticate running LiveKit: %w", err)
	}
	l.process = p
	l.pending = old.ConfigHash != l.desired.ConfigHash || old.Version != l.desired.Version
	slog.Info("adopted LiveKit", "pid", p.Pid, "pending", l.pending)
	return nil
}

func (l *EmbeddedLiveKit) launch(parent context.Context) error {
	state := l.desired
	probe, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", state.Port))
	if err != nil {
		return fmt.Errorf("LiveKit signaling port in use: %w", err)
	}
	probe.Close()
	cmd := exec.Command(state.Bin, "--config", l.path("livekit.yaml"))
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
	if err = cmd.Start(); err != nil {
		return err
	}
	l.process = cmd.Process
	state.PID = cmd.Process.Pid
	l.activePort.Store(int32(state.Port))
	ready, cancel := context.WithTimeout(parent, 12*time.Second)
	defer cancel()
	for alive(l.process) {
		if _, err = l.client().rooms(ready); err == nil {
			if err = atomicfile.JSON(l.path("livekit.state.json"), state); err != nil {
				l.stop()
				return err
			}
			if l.pending {
				l.pending = false
				if l.changed != nil {
					l.changed(false)
				}
			}
			return nil
		}
		select {
		case <-ready.Done():
			l.stop()
			return fmt.Errorf("LiveKit startup: %w", ready.Err())
		case <-time.After(80 * time.Millisecond):
		}
	}
	l.release()
	return errors.New("LiveKit exited during startup")
}

func (l *EmbeddedLiveKit) WatchEngine(occupied func() bool, changed func(bool)) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.occupied, l.changed = occupied, changed
	if l.pending {
		l.changed(true)
	}
}

func (l *EmbeddedLiveKit) RestartEngine(ctx context.Context) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.pending {
		return fault.NoEngineRestart
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	l.stop()
	// Complete the switch even if the initiating browser disconnects.
	return l.launch(context.Background())
}

func (l *EmbeddedLiveKit) monitor(ctx context.Context) {
	defer close(l.done)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := l.inspect(ctx); err != nil && ctx.Err() == nil {
				slog.Warn("LiveKit supervisor", "error", err)
			}
		}
	}
}

func (l *EmbeddedLiveKit) inspect(ctx context.Context) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.keep || ctx.Err() != nil {
		return nil
	}
	if !alive(l.process) {
		l.release()
		return l.launch(ctx)
	}
	if !l.pending || l.occupied == nil || l.occupied() {
		return nil
	}
	rooms, err := l.client().rooms(ctx)
	if err != nil {
		return err
	}
	for _, r := range rooms {
		if r.NumParticipants != 0 || r.Count != 0 {
			return nil
		}
	}
	if l.occupied() || ctx.Err() != nil {
		return nil
	}
	l.stop()
	return l.launch(ctx)
}

func (l *EmbeddedLiveKit) release() {
	if l.process != nil {
		l.process.Release()
		l.process = nil
	}
}

func (l *EmbeddedLiveKit) stop() {
	if alive(l.process) {
		l.process.Signal(syscall.SIGTERM)
		if !waitExit(l.process, 4*time.Second) {
			l.process.Kill()
			waitExit(l.process, time.Second)
		}
	}
	l.release()
	os.Remove(l.path("livekit.state.json"))
}

func (l *EmbeddedLiveKit) Preserve() {
	l.mu.Lock()
	l.keep = true
	l.mu.Unlock()
}

func (l *EmbeddedLiveKit) Close() {
	if l.cancel == nil {
		return
	}
	l.cancel()
	<-l.done
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.keep {
		if l.Config.RestartMode == "exec" {
			l.signals.handoff()
		}
		l.release()
	} else {
		l.stop()
	}
}
