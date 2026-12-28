package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
)

type Provider interface {
	Current(*http.Request) (store.User, error)
	Session(http.ResponseWriter, *http.Request, string) (store.User, error)
	Logout(http.ResponseWriter, *http.Request) error
}

type NickProvider struct {
	Sessions   store.Sessions
	AdminToken string
}

const cookieName = "tsuguspeak_sid"
const lifetime = 30 * 24 * time.Hour

func Secure(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func sid(r *http.Request) string {
	c, err := r.Cookie(cookieName)
	if err != nil {
		return ""
	}
	return c.Value
}

func digest(s string) string {
	d := sha256.Sum256([]byte(s))
	return hex.EncodeToString(d[:])
}

func (n NickProvider) Current(r *http.Request) (store.User, error) {
	raw := sid(r)
	if raw == "" {
		return store.User{}, fault.Unauthorized
	}
	return n.Sessions.Lookup(digest(raw))
}

func (n NickProvider) Session(w http.ResponseWriter, r *http.Request, name string) (store.User, error) {
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > 64 || strings.ContainsAny(name, "\r\n\x00") {
		return store.User{}, fault.BadInput
	}
	raw := sid(r)
	if _, err := n.Current(r); errors.Is(err, fault.Unauthorized) {
		raw = rand.Text() + rand.Text()
	} else if err != nil {
		return store.User{}, err
	}
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	admin := ok && n.AdminToken != "" && subtle.ConstantTimeCompare([]byte(token), []byte(n.AdminToken)) == 1
	user, err := n.Sessions.SaveSession(digest(raw), name, admin, time.Now().Add(lifetime))
	if err != nil {
		return store.User{}, err
	}
	setCookie(w, r, raw, int(lifetime.Seconds()))
	return user, nil
}

func (n NickProvider) Logout(w http.ResponseWriter, r *http.Request) error {
	if err := n.Sessions.Revoke(digest(sid(r))); err != nil {
		return err
	}
	setCookie(w, r, "", -1)
	return nil
}

func setCookie(w http.ResponseWriter, r *http.Request, value string, age int) {
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: value, Path: "/", HttpOnly: true, Secure: Secure(r), SameSite: http.SameSiteLaxMode, MaxAge: age})
}
