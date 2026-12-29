package api

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/agent"
	"tsuguspeak/internal/auth"
	"tsuguspeak/internal/config"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/hub"
	"tsuguspeak/internal/media"
	"tsuguspeak/internal/sounds"
	"tsuguspeak/internal/store"
	"tsuguspeak/internal/update"
)

type Server struct {
	limits  *mediaLimits
	Updates update.Service
	Auth    auth.Provider
	Hub     *hub.Hub
	Media   media.Backend
	Agents  agent.Provider
	Sounds  *sounds.Shelf
}

type handler func(http.ResponseWriter, *http.Request) (any, error)

func reply(fn handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		v, err := fn(w, r)
		if err != nil {
			fault.Write(w, err)
			return
		}
		if v == nil {
			v = map[string]bool{"ok": true}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(v)
	}
}

func decode[T any](w http.ResponseWriter, r *http.Request) (T, error) {
	var q T
	if r.Body == http.NoBody {
		return q, nil
	}
	mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if mt != "application/json" {
		return q, fault.BadInput
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&q); err != nil || !errors.Is(dec.Decode(new(any)), io.EOF) {
		return q, fault.BadInput
	}
	return q, nil
}

func post[T any](s Server, fn func(store.User, T, *http.Request) (any, error)) http.HandlerFunc {
	return reply(func(w http.ResponseWriter, r *http.Request) (any, error) {
		u, err := s.Auth.Current(r)
		if err != nil {
			return nil, err
		}
		if err = access.Check(u, access.Channel, ""); err != nil {
			return nil, err
		}
		q, err := decode[T](w, r)
		if err != nil {
			return nil, err
		}
		return fn(u, q, r)
	})
}

type empty struct{}
type channelID struct {
	ID string `json:"channel_id"`
}

type guildID struct {
	ID string `json:"guild_id"`
}

func (s Server) Handler(dist fs.FS) http.Handler {
	s.limits = newMediaLimits(config.MediaRateKbps())
	mux := http.NewServeMux()
	mux.HandleFunc("GET /_ir/health", reply(func(http.ResponseWriter, *http.Request) (any, error) {
		return map[string]any{"ok": true, "service": "tsuguspeak"}, nil
	}))
	s.images(mux)
	s.sounds(mux)
	mux.HandleFunc("GET /v1/internal/serverlinks", reply(func(http.ResponseWriter, *http.Request) (any, error) {
		return []string{}, nil
	}))
	mux.HandleFunc("GET /v1/internal/me", reply(func(_ http.ResponseWriter, r *http.Request) (any, error) { return s.Auth.Current(r) }))
	mux.HandleFunc("POST /v1/internal/session", reply(func(w http.ResponseWriter, r *http.Request) (any, error) {
		q, err := decode[struct {
			Name string `json:"name"`
		}](w, r)
		if err != nil {
			return nil, err
		}
		u, err := s.Auth.Session(w, r, q.Name)
		if err != nil {
			return nil, err
		}
		return s.profile(u), nil
	}))
	mux.HandleFunc("POST /v1/internal/session.logout", reply(func(w http.ResponseWriter, r *http.Request) (any, error) {
		u, err := s.Auth.Current(r)
		if err != nil && !errors.Is(err, fault.Unauthorized) {
			return nil, err
		}
		if err = s.Auth.Logout(w, r, u); err != nil {
			return nil, err
		}
		if u.ID != "" {
			s.Hub.Revoke(u.ID, u.SessionID)
			s.Hub.AdminEvent("auth.members.updated", nil)
		}
		return nil, nil
	}))
	s.identity(mux)
	mux.HandleFunc("POST /v1/guild.list", post(s, func(store.User, empty, *http.Request) (any, error) {
		cfg := s.Hub.Settings()
		return map[string]any{"data": []map[string]string{{"id": store.GuildID, "name": cfg.ServerName, "avatar": cfg.Face}}}, nil
	}))
	mux.HandleFunc("POST /v1/channel.list", post(s, func(_ store.User, q guildID, _ *http.Request) (any, error) {
		if q.ID != "" && q.ID != store.GuildID {
			return nil, fault.NotFound
		}
		return map[string]any{"data": s.Hub.Channels()}, nil
	}))
	type create struct {
		GuildID string   `json:"guild_id"`
		Data    hub.Edit `json:"data"`
	}
	mux.HandleFunc("POST /v1/channel.create", post(s, func(u store.User, q create, _ *http.Request) (any, error) {
		if q.GuildID != store.GuildID {
			return nil, fault.NotFound
		}
		return s.Hub.Edit(u, "", q.Data)
	}))
	type update struct {
		channelID
		Data hub.Edit `json:"data"`
	}
	mux.HandleFunc("POST /v1/channel.update", post(s, func(u store.User, q update, _ *http.Request) (any, error) {
		if q.ID == "" {
			return nil, fault.BadInput
		}
		return s.Hub.Edit(u, q.ID, q.Data)
	}))
	mux.HandleFunc("POST /v1/channel.delete", post(s, func(u store.User, q channelID, _ *http.Request) (any, error) {
		return nil, s.Hub.Delete(u, q.ID)
	}))
	s.voice(mux)
	s.timeline(mux)
	s.updates(mux)
	mux.Handle("GET /livekit", s.Media)
	mux.Handle("GET /livekit/", s.Media)
	mux.HandleFunc("POST "+media.HookPath, reply(func(_ http.ResponseWriter, r *http.Request) (any, error) {
		return nil, s.Media.Webhook(r, s.Hub.Permission)
	}))
	missing := func(w http.ResponseWriter, r *http.Request) { fault.Write(w, fault.NotFound) }
	mux.HandleFunc("GET /v1/", missing)
	mux.HandleFunc("POST /v1/", missing)
	files := http.FileServerFS(dist)
	mux.HandleFunc("GET /sw.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		files.ServeHTTP(w, r)
	})
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		// App bundles, hashed assets, and icons are not bulk user media: never queue them behind the 1 Mbps media limiter.
		// Only emit long Cache-Control headers when the target file actually exists so 404s are never pinned.
		clean := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if r.URL.Path == "/" || strings.HasSuffix(r.URL.Path, ".html") {
			w.Header().Set("Cache-Control", "no-cache")
		} else if info, err := fs.Stat(dist, clean); err == nil && !info.IsDir() {
			if strings.HasPrefix(clean, "assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			} else {
				switch path.Ext(clean) {
				case ".png", ".ico", ".svg", ".webp":
					w.Header().Set("Cache-Control", "public, max-age=604800")
				}
			}
		}
		files.ServeHTTP(w, r)
	})
	protection := http.NewCrossOriginProtection()
	protection.SetDenyHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fault.Write(w, fault.Forbidden) }))
	return protection.Handler(mux)
}

func origin(r *http.Request) string {
	if auth.Secure(r) {
		return "wss://" + r.Host
	}
	return "ws://" + r.Host
}

func (s Server) voice(mux *http.ServeMux) {
	const prefix = "POST /v1/internal/voice."
	mux.HandleFunc("GET /v1/internal/voice.ws", s.socket)
	mux.HandleFunc(prefix+"state", post(s, func(u store.User, _ empty, _ *http.Request) (any, error) { return s.Hub.State(u), nil }))
	mux.HandleFunc(prefix+"logs", post(s, func(u store.User, q channelID, _ *http.Request) (any, error) {
		logs, err := s.Hub.Logs(u, q.ID)
		return map[string]any{"channel_id": q.ID, "logs": logs}, err
	}))
	mux.HandleFunc(prefix+"join", post(s, func(u store.User, q hub.JoinRequest, r *http.Request) (any, error) {
		return s.Hub.Join(u, q, access.Remote(r), origin(r))
	}))
	mux.HandleFunc(prefix+"token.refresh", post(s, func(u store.User, q channelID, r *http.Request) (any, error) {
		return s.Hub.Refresh(u, q.ID, origin(r))
	}))
	mux.HandleFunc(prefix+"leave", post(s, func(u store.User, _ empty, _ *http.Request) (any, error) { return nil, s.Hub.Leave(u, "") }))
	type member struct {
		ID string `json:"user_id"`
	}
	type move struct {
		member
		Target string `json:"target_channel_id"`
	}
	mux.HandleFunc(prefix+"move", post(s, func(u store.User, q move, _ *http.Request) (any, error) {
		return nil, s.Hub.Move(u, q.ID, q.Target)
	}))
	mux.HandleFunc(prefix+"kick", post(s, func(u store.User, q member, _ *http.Request) (any, error) {
		if q.ID == "" {
			return nil, fault.BadInput
		}
		return nil, s.Hub.Leave(u, q.ID)
	}))
	type gag struct {
		member
		Gagged *bool `json:"gagged"`
	}
	mux.HandleFunc(prefix+"gag", post(s, func(u store.User, q gag, _ *http.Request) (any, error) {
		if q.Gagged == nil {
			return nil, fault.BadInput
		}
		return nil, s.Hub.Gag(u, q.ID, *q.Gagged)
	}))
	mux.HandleFunc(prefix+"mute", post(s, func(u store.User, q hub.Mute, _ *http.Request) (any, error) { return nil, s.Hub.Mute(u, q) }))
	type trail struct {
		channelID
		On     *bool  `json:"on"`
		Toggle string `json:"toggle_user_id"`
	}
	mux.HandleFunc(prefix+"trail.set", post(s, func(u store.User, q trail, _ *http.Request) (any, error) { return s.Hub.Trail(u, q.ID, q.On, q.Toggle) }))
	mux.HandleFunc(prefix+"chat.send", post(s, func(u store.User, q hub.Message, _ *http.Request) (any, error) { return s.Hub.Chat(u, q) }))
	mux.HandleFunc(prefix+"chat.delete", post(s, func(u store.User, q hub.Deletion, _ *http.Request) (any, error) { return nil, s.Hub.DeleteChat(u, q) }))
	mux.HandleFunc(prefix+"settings.get", post(s, func(store.User, empty, *http.Request) (any, error) { return s.Hub.Settings(), nil }))
	mux.HandleFunc(prefix+"settings.update", post(s, func(u store.User, q hub.SettingsPatch, _ *http.Request) (any, error) { return s.Hub.Configure(u, q) }))
	mux.HandleFunc(prefix+"agent.list", post(s, func(u store.User, _ empty, r *http.Request) (any, error) {
		if err := access.Check(u, access.Member, ""); err != nil {
			return nil, err
		}
		list, err := s.Agents.List(r.Context())
		return map[string]any{"data": list}, err
	}))
}
