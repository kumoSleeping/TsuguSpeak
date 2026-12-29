package api

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
	"time"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
)

const (
	avatarLimit = 2 << 20
	imageLimit  = 5 << 20
)

func (s Server) profile(u store.User) any {
	s.Hub.Profile(u)
	s.Hub.AdminEvent("auth.members.updated", nil)
	return map[string]any{"user": u}
}

func (s Server) images(mux *http.ServeMux) {
	type rename struct {
		Name string `json:"name"`
	}
	mux.HandleFunc("POST /v1/internal/me.update", post(s, func(u store.User, q rename, _ *http.Request) (any, error) {
		changed, err := s.Auth.Update(u, q.Name)
		if err != nil {
			return nil, err
		}
		return s.profile(changed), nil
	}))
	for _, method := range []string{"PUT", "DELETE"} {
		mux.HandleFunc(method+" /v1/internal/me.avatar", reply(s.changeAvatar))
		mux.HandleFunc(method+" /v1/internal/face", reply(s.changeFace))
		mux.HandleFunc(method+" /v1/internal/channels/{id}/avatar", reply(s.changeChannelFace))
	}
	mux.HandleFunc("GET /v1/internal/face", func(w http.ResponseWriter, r *http.Request) {
		s.serveAvatar(w, r, store.ServerFace)
	})
	mux.HandleFunc("GET /v1/internal/users/{id}/avatar", func(w http.ResponseWriter, r *http.Request) {
		if _, err := s.Auth.Current(r); err != nil {
			fault.Write(w, err)
			return
		}
		id := r.PathValue("id")
		if !strings.HasPrefix(id, "u_") {
			http.NotFound(w, r)
			return
		}
		s.serveAvatar(w, r, id)
	})
	mux.HandleFunc("GET /v1/internal/channels/{id}/avatar", func(w http.ResponseWriter, r *http.Request) {
		if _, err := s.Auth.Current(r); err != nil {
			fault.Write(w, err)
			return
		}
		s.serveAvatar(w, r, store.ChannelFace(r.PathValue("id")))
	})
	mux.HandleFunc("POST /v1/internal/voice.upload", reply(s.upload))
	const images = "GET /v1/internal/voice.images/{channel_id}/{id}"
	mux.HandleFunc(images, s.chatImage)
	mux.HandleFunc(images+"/thumb", s.chatImage)
}

func (s Server) changeAvatar(w http.ResponseWriter, r *http.Request) (any, error) {
	u, err := s.Auth.Current(r)
	if err != nil {
		return nil, err
	}
	img, err := s.readImage(w, r, avatarLimit)
	if err != nil {
		return nil, err
	}
	if err = s.Hub.SetAvatar(u, img); err != nil {
		return nil, err
	}
	changed, err := s.Auth.Current(r)
	if err != nil {
		return nil, err
	}
	return s.profile(changed), nil
}

func (s Server) changeFace(w http.ResponseWriter, r *http.Request) (any, error) {
	u, err := s.Auth.Current(r)
	if err != nil {
		return nil, err
	}
	if err = access.Check(u, access.Admin, ""); err != nil {
		return nil, err
	}
	img, err := s.readImage(w, r, avatarLimit)
	if err != nil {
		return nil, err
	}
	url, err := s.Hub.SetFace(u, img)
	return map[string]string{"face": url}, err
}

func (s Server) changeChannelFace(w http.ResponseWriter, r *http.Request) (any, error) {
	u, err := s.Auth.Current(r)
	if err != nil {
		return nil, err
	}
	id := r.PathValue("id")
	if err = s.Hub.CanEdit(u, id); err != nil {
		return nil, err
	}
	img, err := s.readImage(w, r, avatarLimit)
	if err != nil {
		return nil, err
	}
	return s.Hub.SetChannelFace(u, id, img)
}

func (s Server) upload(w http.ResponseWriter, r *http.Request) (any, error) {
	u, err := s.Auth.Current(r)
	if err != nil {
		return nil, err
	}
	room := r.URL.Query().Get("channel_id")
	if room == "" {
		return nil, fault.BadInput
	}
	if err = s.Hub.CanUpload(u, room); err != nil {
		return nil, err
	}
	img, err := s.readImage(w, r, imageLimit)
	if err != nil {
		return nil, err
	}
	url, err := s.Hub.Upload(u, room, img)
	return map[string]string{"url": url}, err
}

func (s Server) serveAvatar(w http.ResponseWriter, r *http.Request, owner string) {
	a, err := s.Hub.Avatar(owner)
	if errors.Is(err, fault.NotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		fault.Write(w, err)
		return
	}
	w.Header().Set("ETag", `"`+a.Version+`"`)
	if r.URL.Query().Get("v") == a.Version {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "private, no-cache")
	}
	serveImage(s.MediaDownload(w, r), r, a.Image)
}

func (s Server) chatImage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	u, err := s.Auth.Current(r)
	if err != nil {
		fault.Write(w, err)
		return
	}
	img, err := s.loadChatImage(u, r)
	if err != nil {
		fault.Write(w, err)
		return
	}
	// Only the device worker opts in. Browser HTTP caches and protected
	// rooms keep the original no-store policy.
	if r.Header.Get("X-Tsu-Device") == "1" {
		for _, room := range s.Hub.Channels() {
			if room.ID == r.PathValue("channel_id") && !room.Locked {
				w.Header().Set("Cache-Control", "private")
				w.Header().Add("Vary", "X-Tsu-Device")
				break
			}
		}
	}
	serveImage(s.MediaDownload(w, r), r, img)
}

func (s Server) loadChatImage(u store.User, r *http.Request) (store.Image, error) {
	id := r.PathValue("id")
	if strings.Contains(id, "/") {
		return store.Image{}, fault.NotFound
	}
	if strings.HasSuffix(r.Pattern, "/thumb") {
		// Share the full-decode slot with upload validation, never with file transmission.
		select {
		case decodeSlot <- struct{}{}:
			defer func() { <-decodeSlot }()
		case <-r.Context().Done():
			return store.Image{}, r.Context().Err()
		}
		id = store.ThumbnailKey(id)
	}
	return s.Hub.ChatImage(u, r.PathValue("channel_id"), id)
}

func serveImage(w http.ResponseWriter, r *http.Request, img store.Image) {
	w.Header().Set("Content-Type", img.MIME)
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(img.Body))
}

func (s Server) readImage(w http.ResponseWriter, r *http.Request, limit int) (store.Image, error) {
	if r.Method == http.MethodDelete {
		return store.Image{}, nil
	}
	tooLarge, wrongFormat := fault.ImageTooLarge, fault.ImageFormat
	if limit == avatarLimit {
		tooLarge, wrongFormat = fault.AvatarTooLarge, fault.AvatarFormat
	}
	declared, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	jsonAvatar := limit == avatarLimit && declared == "application/json"
	maxBody := limit
	if jsonAvatar {
		maxBody = 2 * limit
	}
	if r.ContentLength > int64(maxBody) {
		return store.Image{}, tooLarge
	}
	var body io.Reader
	if jsonAvatar {
		body = http.MaxBytesReader(w, r.Body, int64(maxBody))
	} else {
		body = s.MediaUpload(w, r, int64(maxBody))
	}
	data, err := io.ReadAll(body)
	if err != nil {
		var size *http.MaxBytesError
		if errors.As(err, &size) {
			return store.Image{}, tooLarge
		}
		return store.Image{}, fault.BadInput
	}
	// Ir clients may also send an avatar as base64 or a data URL.
	if jsonAvatar {
		var q struct {
			Avatar string `json:"avatar"`
		}
		if json.Unmarshal(data, &q) != nil {
			return store.Image{}, fault.BadInput
		}
		if strings.HasPrefix(q.Avatar, "data:") {
			_, q.Avatar, _ = strings.Cut(q.Avatar, ",")
		}
		data, err = base64.StdEncoding.DecodeString(q.Avatar)
		if err != nil {
			return store.Image{}, fault.BadInput
		}
		if len(data) > limit {
			return store.Image{}, tooLarge
		}
		declared = ""
	}
	kind := http.DetectContentType(data)
	if kind == "image/gif" && limit != imageLimit {
		return store.Image{}, wrongFormat
	}
	if declared != "" && declared != "application/octet-stream" && declared != kind {
		return store.Image{}, wrongFormat
	}
	width, height, ok := dimensions(data, kind)
	if !ok {
		return store.Image{}, wrongFormat
	}
	return store.Image{Body: data, MIME: kind, Width: width, Height: height}, nil
}
