package api

import (
	"log/slog"
	"net/http"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
)

func public[T any](fn func(http.ResponseWriter, *http.Request, T) (any, error)) http.HandlerFunc {
	return reply(func(w http.ResponseWriter, r *http.Request) (any, error) {
		q, err := decode[T](w, r)
		if err != nil {
			return nil, err
		}
		return fn(w, r, q)
	})
}

func (s Server) adminGet(fn func(store.User) (any, error)) http.HandlerFunc {
	return reply(func(_ http.ResponseWriter, r *http.Request) (any, error) {
		u, err := s.Auth.Current(r)
		if err != nil {
			return nil, err
		}
		if err = access.Check(u, access.Admin, ""); err != nil {
			return nil, err
		}
		return fn(u)
	})
}

func (s Server) identity(mux *http.ServeMux) {
	const prefix = "POST /v1/internal/auth."
	type apply struct {
		Name     string `json:"name"`
		Verifier string `json:"verifier"`
	}
	mux.HandleFunc(prefix+"apply", public(func(_ http.ResponseWriter, r *http.Request, q apply) (any, error) {
		a, fresh, err := s.Auth.Apply(r, q.Name, q.Verifier)
		if err != nil {
			return nil, err
		}
		if fresh {
			s.Hub.AdminEvent("auth.request.added", a)
		}
		return map[string]any{"id": a.ID, "name": a.Name, "status": store.Pending, "expires_at": a.Expires}, nil
	}))
	type poll struct {
		ID     string `json:"id"`
		Secret string `json:"secret"`
	}
	mux.HandleFunc(prefix+"poll", public(func(w http.ResponseWriter, r *http.Request, q poll) (any, error) {
		status, u, err := s.Auth.Poll(w, r, q.ID, q.Secret)
		if err != nil {
			return nil, err
		}
		result := map[string]any{"status": status}
		if status == store.Approved {
			result["user"] = u
			s.Hub.AdminEvent("auth.members.updated", nil)
		}
		return result, nil
	}))
	type claim struct {
		Name  string `json:"name"`
		Token string `json:"token"`
	}
	mux.HandleFunc(prefix+"claim", public(func(w http.ResponseWriter, r *http.Request, q claim) (any, error) {
		u, err := s.Auth.Claim(w, r, q.Name, q.Token)
		if err != nil {
			return nil, err
		}
		s.Hub.AdminEvent("auth.members.updated", nil)
		return map[string]any{"user": u}, nil
	}))
	s.logins(mux)
	mux.HandleFunc("GET /v1/internal/auth.requests", s.adminGet(func(store.User) (any, error) { return s.Auth.Requests() }))
	type approval struct {
		ID     string `json:"id"`
		Allow  *bool  `json:"allow"`
		Target string `json:"user_id"`
	}
	mux.HandleFunc(prefix+"approve", post(s, func(u store.User, q approval, _ *http.Request) (any, error) {
		if err := access.Check(u, access.Admin, ""); err != nil {
			return nil, err
		}
		if q.ID == "" || q.Allow == nil {
			return nil, fault.BadInput
		}
		a, err := s.Auth.Decide(q.ID, *q.Allow, q.Target, u)
		if err != nil {
			return nil, err
		}
		s.Hub.AdminEvent("auth.request.updated", a)
		return nil, nil
	}))
	type gate struct {
		Open *bool `json:"open"`
	}
	mux.HandleFunc(prefix+"gate", post(s, func(u store.User, q gate, _ *http.Request) (any, error) {
		if err := access.Check(u, access.Admin, ""); err != nil {
			return nil, err
		}
		if q.Open == nil {
			return nil, fault.BadInput
		}
		if err := s.Auth.Gate(*q.Open); err != nil {
			return nil, err
		}
		s.Hub.AdminEvent("auth.gate.updated", q)
		return q, nil
	}))
	mux.HandleFunc("GET /v1/internal/members", s.adminGet(func(u store.User) (any, error) {
		accounts, err := s.Auth.Members(u.SessionID)
		return map[string]any{"members": accounts}, err
	}))
	type role struct {
		ID    string `json:"user_id"`
		Admin *bool  `json:"admin"`
	}
	mux.HandleFunc("POST /v1/internal/members.role", post(s, func(u store.User, q role, _ *http.Request) (any, error) {
		if err := access.Check(u, access.Master, ""); err != nil {
			return nil, err
		}
		if q.ID == "" || q.Admin == nil {
			return nil, fault.BadInput
		}
		changed, err := s.Auth.SetRole(u.ID, q.ID, *q.Admin)
		if err != nil {
			return nil, err
		}
		s.Hub.Profile(changed)
		s.Hub.AdminEvent("auth.members.updated", nil)
		return map[string]any{"user": changed}, nil
	}))
	type revoke struct {
		ID        string `json:"user_id"`
		SessionID string `json:"session_id"`
	}
	mux.HandleFunc("POST /v1/internal/members.revoke", post(s, func(u store.User, q revoke, _ *http.Request) (any, error) {
		if q.ID == "" {
			return nil, fault.BadInput
		}
		if q.ID != u.ID {
			if err := access.Check(u, access.Admin, ""); err != nil {
				return nil, err
			}
		}
		if err := s.Auth.Revoke(u, q.ID, q.SessionID); err != nil {
			return nil, err
		}
		s.Hub.Revoke(q.ID, q.SessionID)
		s.Hub.AdminEvent("auth.members.updated", nil)
		return nil, nil
	}))
}

// logins: one-time links and name with password, beside the approval queue.
func (s Server) logins(mux *http.ServeMux) {
	const prefix = "POST /v1/internal/auth."
	// signedIn ends the session this browser held before it became someone else's.
	signedIn := func(u, before store.User) (any, error) {
		if before.SessionID != "" {
			// The new cookie is already on its way: a failure here must not read as a failed sign-in.
			if err := s.Auth.End(before.SessionID); err != nil {
				slog.Error("end replaced session", "error", err)
			}
			s.Hub.Revoke(before.ID, before.SessionID)
		}
		s.Hub.AdminEvent("auth.members.updated", nil)
		return map[string]any{"user": u}, nil
	}
	type issue struct {
		ID     string `json:"user_id"`
		Invite bool   `json:"invite"`
	}
	mux.HandleFunc(prefix+"link.issue", post(s, func(u store.User, q issue, _ *http.Request) (any, error) {
		if (q.ID == "") != q.Invite {
			return nil, fault.BadInput
		}
		// Anyone may link their own account elsewhere; for others it is the Master's alone.
		if q.ID != u.ID {
			if err := access.Check(u, access.Master, ""); err != nil {
				return nil, err
			}
		}
		token, expires, err := s.Auth.Issue(u, q.ID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"token": token, "expires_at": expires * 1000}, nil
	}))
	type link struct {
		Token string `json:"token"`
	}
	mux.HandleFunc(prefix+"link", public(func(_ http.ResponseWriter, _ *http.Request, q link) (any, error) {
		u, err := s.Auth.Peek(q.Token)
		if err != nil {
			return nil, err
		}
		return map[string]any{"id": u.ID, "name": u.Name, "avatar": u.Avatar}, nil
	}))
	type redeem struct {
		Token string `json:"token"`
		Name  string `json:"name"`
	}
	mux.HandleFunc(prefix+"redeem", public(func(w http.ResponseWriter, r *http.Request, q redeem) (any, error) {
		before, _ := s.Auth.Current(r)
		u, err := s.Auth.Redeem(w, r, q.Token, q.Name)
		if err != nil {
			return nil, err
		}
		return signedIn(u, before)
	}))
	type login struct {
		Name     string `json:"name"`
		Password string `json:"password"`
	}
	mux.HandleFunc(prefix+"login", public(func(w http.ResponseWriter, r *http.Request, q login) (any, error) {
		before, _ := s.Auth.Current(r)
		u, err := s.Auth.PasswordLogin(w, r, q.Name, q.Password)
		if err != nil {
			return nil, err
		}
		return signedIn(u, before)
	}))
	mux.HandleFunc("GET /v1/internal/auth.password", reply(func(_ http.ResponseWriter, r *http.Request) (any, error) {
		u, err := s.Auth.Current(r)
		if err != nil {
			return nil, err
		}
		set, err := s.Auth.HasPassword(u.ID)
		return map[string]bool{"set": set}, err
	}))
	type password struct {
		Password *string `json:"password"`
	}
	mux.HandleFunc(prefix+"password", post(s, func(u store.User, q password, _ *http.Request) (any, error) {
		if q.Password == nil {
			return nil, fault.BadInput
		}
		return nil, s.Auth.SetPassword(u, *q.Password)
	}))
}
