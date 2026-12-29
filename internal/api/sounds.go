package api

import (
	"bytes"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"time"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/sounds"
	"tsuguspeak/internal/store"
)

// A pack sent at the pace of the shared budget takes longer than a request may otherwise.
const packTime = 90 * time.Second

var packTooLarge = &fault.Kind{Status: 413, Code: "pack_too_large", Message: "音声包不能超过 2 MB"}

func (s Server) sounds(mux *http.ServeMux) {
	if s.Sounds == nil {
		return
	}
	// What was put in the folder while the server was down.
	if id := s.Hub.Settings().SoundPack; id != "" {
		s.heard(id)
	}
	admin := func(fn func(store.User, http.ResponseWriter, *http.Request) (any, error)) http.HandlerFunc {
		return reply(func(w http.ResponseWriter, r *http.Request) (any, error) {
			u, err := s.Auth.Current(r)
			if err != nil {
				return nil, err
			}
			if err = access.Check(u, access.Admin, ""); err != nil {
				return nil, err
			}
			return fn(u, w, r)
		})
	}
	mux.HandleFunc("GET /v1/internal/sounds", admin(func(_ store.User, _ http.ResponseWriter, _ *http.Request) (any, error) {
		packs, err := s.Sounds.List()
		if err != nil {
			return nil, err
		}
		if id := s.Hub.Settings().SoundPack; id != "" {
			s.heard(id)
		}
		return map[string]any{"packs": packs, "dir": s.Sounds.Dir}, nil
	}))
	mux.HandleFunc("POST /v1/internal/sounds.use", post(s, func(u store.User, q struct {
		ID string `json:"id"`
	}, _ *http.Request) (any, error) {
		if err := access.Check(u, access.Admin, ""); err != nil {
			return nil, err
		}
		if q.ID == "" {
			return s.Hub.SetSounds(u, "", nil)
		}
		p, err := s.Sounds.Pack(q.ID)
		if err != nil {
			return nil, err
		}
		return s.Hub.SetSounds(u, p.ID, p.Files)
	}))
	mux.HandleFunc("PUT /v1/internal/sounds/{id}", admin(s.putSounds))
	mux.HandleFunc("DELETE /v1/internal/sounds/{id}", admin(func(_ store.User, _ http.ResponseWriter, r *http.Request) (any, error) {
		id := r.PathValue("id")
		if err := s.Sounds.Delete(id); err != nil {
			return nil, err
		}
		return nil, s.Hub.SoundsChanged(id, nil)
	}))
	mux.HandleFunc("GET /v1/internal/sounds/{id}/{file}", s.serveSound)
}

// heard has a pack in use heard as it now is in its folder.
func (s Server) heard(id string) {
	p, err := s.Sounds.Pack(id)
	if err != nil {
		var k *fault.Kind
		if !errors.As(err, &k) {
			slog.Error("read sound pack", "error", err)
			return
		}
	}
	if err = s.Hub.SoundsChanged(id, p.Files); err != nil {
		slog.Error("save sound pack", "error", err)
	}
}

func (s Server) putSounds(_ store.User, w http.ResponseWriter, r *http.Request) (any, error) {
	if r.ContentLength > sounds.MaxPack {
		return nil, packTooLarge
	}
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(packTime))
	body := s.MediaUpload(w, r, sounds.MaxPack)
	defer body.Close()
	archive, err := io.ReadAll(body)
	if err != nil {
		var size *http.MaxBytesError
		if errors.As(err, &size) {
			return nil, packTooLarge
		}
		return nil, fault.BadInput
	}
	p, ignored, err := s.Sounds.Put(r.PathValue("id"), archive)
	if err != nil {
		return nil, err
	}
	if err = s.Hub.SoundsChanged(p.ID, p.Files); err != nil {
		return nil, err
	}
	return map[string]any{"pack": p, "ignored": ignored}, nil
}

func (s Server) serveSound(w http.ResponseWriter, r *http.Request) {
	if _, err := s.Auth.Current(r); err != nil {
		fault.Write(w, err)
		return
	}
	sound, err := s.Sounds.Sound(r.PathValue("id"), r.PathValue("file"))
	if err != nil {
		fault.Write(w, err)
		return
	}
	h := w.Header()
	h.Set("Content-Type", sound.MIME)
	h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("ETag", `"`+sound.Version+`"`)
	if r.URL.Query().Get("v") == sound.Version {
		h.Set("Cache-Control", "private, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "private, no-cache")
	}
	http.ServeContent(s.MediaDownload(w, r), r, "", time.Time{}, bytes.NewReader(sound.Body))
}
