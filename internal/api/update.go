package api

import (
	"net/http"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/store"
)

func (s Server) updates(mux *http.ServeMux) {
	const path = "/v1/internal/update"
	mux.HandleFunc("GET "+path, reply(func(_ http.ResponseWriter, r *http.Request) (any, error) {
		if _, err := s.Auth.Current(r); err != nil {
			return nil, err
		}
		return s.Updates.State(), nil
	}))
	type check struct {
		Beta *bool `json:"beta"`
	}
	mux.HandleFunc("POST "+path+"/check", post(s, func(u store.User, q check, r *http.Request) (any, error) {
		if err := access.Check(u, access.Admin, ""); err != nil {
			return nil, err
		}
		return s.Updates.Check(r.Context(), q.Beta)
	}))
	type install struct {
		Force bool `json:"force"`
	}
	mux.HandleFunc("POST "+path, post(s, func(u store.User, q install, r *http.Request) (any, error) {
		if err := access.Check(u, access.Admin, ""); err != nil {
			return nil, err
		}
		return s.Updates.Apply(r.Context(), q.Force)
	}))
	mux.HandleFunc("POST /v1/internal/media.restart", post(s, func(u store.User, _ empty, r *http.Request) (any, error) {
		if err := access.Check(u, access.Admin, ""); err != nil {
			return nil, err
		}
		return s.Updates.RestartMedia(r.Context())
	}))
}
