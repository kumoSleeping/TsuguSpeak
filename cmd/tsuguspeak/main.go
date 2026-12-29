package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"tsuguspeak/internal/agent"
	"tsuguspeak/internal/api"
	"tsuguspeak/internal/auth"
	"tsuguspeak/internal/config"
	"tsuguspeak/internal/hub"
	"tsuguspeak/internal/media"
	"tsuguspeak/internal/sounds"
	"tsuguspeak/internal/store"
	"tsuguspeak/internal/update"
	"tsuguspeak/internal/version"
	"tsuguspeak/web"
)

func main() {
	c := config.Parse()
	if c.Version {
		fmt.Printf("tsuguspeak %s %s\n", version.Version, version.Commit)
		return
	}
	if err := serve(c); err != nil {
		slog.Error("TsuguSpeak stopped", "error", err)
		os.Exit(1)
	}
}

func serve(c config.Config) error {
	if len(c.Command) > 0 {
		return masterCommand(c)
	}
	if c.RestartMode != "exec" && c.RestartMode != "systemd" {
		return errors.New("unknown --restart-mode")
	}
	// Capture this path before an atomic update replaces the running inode.
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	exe, err = filepath.EvalSymlinks(exe)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	plan := restartPlan{request: make(chan os.Signal, 1)}
	signal.Notify(plan.request, syscall.SIGUSR2)
	defer signal.Stop(plan.request)
	if err = run(ctx, c, exe, &plan); err != nil {
		return err
	}
	if plan.listener == nil {
		return nil
	}
	// The old server has stopped accepting. Keep the TCP backlog open while
	// exec loads the new image so immediate reconnects can queue.
	fd, err := syscall.Dup(int(plan.listener.Fd()))
	plan.listener.Close()
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	env := append(os.Environ(), listenerFD+"="+strconv.Itoa(fd))
	return syscall.Exec(exe, os.Args, env)
}

type restartPlan struct {
	request  chan os.Signal
	listener *os.File
}

const listenerFD = "TSUGUSPEAK_LISTENER_FD"

func listen(address string) (net.Listener, error) {
	value, ok := os.LookupEnv(listenerFD)
	if !ok {
		return net.Listen("tcp", address)
	}
	os.Unsetenv(listenerFD)
	fd, err := strconv.Atoi(value)
	if err != nil || fd < 3 {
		return nil, errors.New("invalid inherited listener")
	}
	syscall.CloseOnExec(fd)
	file := os.NewFile(uintptr(fd), "listener")
	if file == nil {
		return nil, errors.New("missing inherited listener")
	}
	defer file.Close()
	return net.FileListener(file)
}

func backend(c config.Config) (media.Backend, error) {
	if c.PublicURL != "" && !media.ValidURL(c.PublicURL) {
		return nil, errors.New("invalid --public-livekit-url")
	}
	switch c.Mode {
	case "disabled":
		return media.DisabledMedia{}, nil
	case "external":
		if !media.ValidURL(c.URL) || c.Key == "" || c.Secret == "" {
			return nil, errors.New("external mode requires --livekit-url (ws or wss), --livekit-key and --livekit-secret")
		}
		public := c.PublicURL
		if public == "" {
			public = c.URL
		}
		return media.ExternalLiveKit{URL: public, API: "http" + strings.TrimPrefix(c.URL, "ws"), Key: c.Key, Secret: c.Secret}, nil
	case "embedded":
		return &media.EmbeddedLiveKit{Config: c}, nil
	default:
		return nil, errors.New("unknown --livekit-mode")
	}
}

func run(ctx context.Context, c config.Config, exe string, plan *restartPlan) error {
	listener, err := listen(c.Listen)
	if err != nil {
		return err
	}
	defer listener.Close()
	c.Listen = listener.Addr().String()
	if err = os.MkdirAll(c.DataDir, 0700); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(c.DataDir, "server.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fmt.Errorf("lock data directory: %w", err)
	}
	db, err := store.Open(filepath.Join(c.DataDir, "tsuguspeak.db"))
	if err != nil {
		return err
	}
	defer db.Close()
	identity, err := auth.New(db, c.DataDir, c.AdminToken)
	if err != nil {
		return err
	}
	b, err := backend(c)
	if err != nil {
		return err
	}
	if err = b.Start(ctx); err != nil {
		return err
	}
	defer b.Close()
	h, err := hub.New(ctx, db, b)
	if err != nil {
		return err
	}
	defer h.Close()
	slots := filepath.Join(c.DataDir, "voice.restart.json")
	if err = h.RestoreSlots(slots); err != nil {
		return err
	}
	updater, err := update.New(update.Options{
		Source: c.UpdateSource, Exe: exe, Beta: c.UpdateBeta, BetaPath: filepath.Join(c.DataDir, "update.beta"),
		Publish: h.UpdateChanged, RestartEngine: b.RestartEngine,
		Restart: func() error {
			select {
			case plan.request <- syscall.SIGUSR2:
			default:
			}
			return nil
		},
	})
	if err != nil {
		return err
	}
	b.WatchEngine(h.Occupied, updater.EngineChanged)
	assets, err := fs.Sub(web.DistFS, "dist")
	if err != nil {
		return err
	}
	service := api.Server{Updates: updater, Auth: identity, Hub: h, Media: b, Agents: agent.NullProvider{}, Sounds: &sounds.Shelf{Dir: filepath.Join(c.DataDir, "sounds", "packs")}}
	server := &http.Server{Handler: service.Handler(assets), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 90 * time.Second}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	slog.Info("TsuguSpeak listening", "address", c.Listen, "media", c.Mode)
	hot := false
	select {
	case err = <-done:
		return fmt.Errorf("serve: %w", err)
	case <-ctx.Done():
	case <-plan.request:
		hot = true
		if c.RestartMode == "exec" {
			plan.listener, err = listener.(*net.TCPListener).File()
			if err != nil {
				return err
			}
		}
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err = server.Shutdown(shutdown); err != nil {
		if !hot {
			return err
		}
		server.Close()
	}
	if !hot || ctx.Err() != nil {
		if plan.listener != nil {
			plan.listener.Close()
			plan.listener = nil
		}
		return nil
	}
	if err = h.SaveSlots(slots); err != nil {
		return err
	}
	b.Preserve()
	return nil
}
