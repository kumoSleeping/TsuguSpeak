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
	"strings"
	"syscall"
	"time"

	"tsuguspeak/internal/agent"
	"tsuguspeak/internal/api"
	"tsuguspeak/internal/auth"
	"tsuguspeak/internal/config"
	"tsuguspeak/internal/hub"
	"tsuguspeak/internal/media"
	"tsuguspeak/internal/store"
	"tsuguspeak/web"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, config.Parse()); err != nil {
		slog.Error("TsuguSpeak stopped", "error", err)
		os.Exit(1)
	}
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

func run(ctx context.Context, c config.Config) error {
	listener, err := net.Listen("tcp", c.Listen)
	if err != nil {
		return err
	}
	defer listener.Close()
	c.Listen = listener.Addr().String()
	if err = os.MkdirAll(c.DataDir, 0700); err != nil {
		return err
	}
	db, err := store.Open(filepath.Join(c.DataDir, "tsuguspeak.db"))
	if err != nil {
		return err
	}
	defer db.Close()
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
	assets, err := fs.Sub(web.DistFS, "dist")
	if err != nil {
		return err
	}
	service := api.Server{Auth: auth.NickProvider{Sessions: db, AdminToken: c.AdminToken}, Hub: h, Media: b, Agents: agent.NullProvider{}}
	server := &http.Server{Handler: service.Handler(assets), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 90 * time.Second}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	slog.Info("TsuguSpeak listening", "address", c.Listen, "media", c.Mode)
	select {
	case err = <-done:
		return fmt.Errorf("serve: %w", err)
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return server.Shutdown(shutdown)
	}
}
