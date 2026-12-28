package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/atomicfile"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
)

type Provider interface {
	Update(store.User, string) (store.User, error)
	Current(*http.Request) (store.User, error)
	Session(http.ResponseWriter, *http.Request, string) (store.User, error)
	Logout(http.ResponseWriter, *http.Request, store.User) error
	Apply(*http.Request, string, string) (store.Application, bool, error)
	Poll(http.ResponseWriter, *http.Request, string, string) (string, store.User, error)
	Claim(http.ResponseWriter, *http.Request, string, string) (store.User, error)
	Requests() (store.Queue, error)
	Decide(string, bool, string, store.User) (store.Application, error)
	Gate(bool) error
	Members(string) ([]store.MemberInfo, error)
	SetRole(string, string, bool) (store.User, error)
	Revoke(store.User, string, string) error
}

type BrowserProvider struct {
	store.Sessions
	adminToken string
	claimPath  string
}

const lifetime = 180 * 24 * time.Hour

func randomToken() string {
	var raw [32]byte
	rand.Read(raw[:])
	return base64.RawURLEncoding.EncodeToString(raw[:])
}

func New(db store.Sessions, dir, admin string) (*BrowserProvider, error) {
	p := &BrowserProvider{Sessions: db, claimPath: filepath.Join(dir, "master-claim"), adminToken: admin}
	master, err := db.MasterID()
	if err != nil {
		return nil, err
	}
	if master != "" {
		if err = RemoveClaim(dir); err != nil {
			return nil, err
		}
		return p, nil
	}
	if _, err = os.Stat(p.claimPath); errors.Is(err, os.ErrNotExist) {
		err = atomicfile.Write(p.claimPath, 0600, func(w io.Writer) error { _, err := io.WriteString(w, randomToken()+"\n"); return err })
	} else if err == nil {
		err = os.Chmod(p.claimPath, 0600)
	}
	return p, err
}

func RemoveClaim(dir string) error {
	err := os.Remove(filepath.Join(dir, "master-claim"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func Secure(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func cookieName(r *http.Request) string {
	if Secure(r) {
		return "__Host-tsuguspeak"
	}
	return "tsuguspeak_sid"
}

func setCookie(w http.ResponseWriter, r *http.Request, value string) {
	age := int(lifetime.Seconds())
	if value == "" {
		age = -1
	}
	http.SetCookie(w, &http.Cookie{Name: cookieName(r), Value: value, Path: "/", HttpOnly: true, Secure: Secure(r), SameSite: http.SameSiteLaxMode, MaxAge: age})
}

func digest(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func device(r *http.Request) string {
	ua := r.UserAgent()
	name := "Browser"
	for _, pair := range [][2]string{{"Edg/", "Edge"}, {"Firefox/", "Firefox"}, {"FxiOS/", "Firefox"}, {"CriOS/", "Chrome"}, {"Chrome/", "Chrome"}, {"Safari/", "Safari"}} {
		if strings.Contains(ua, pair[0]) {
			name = pair[1]
			break
		}
	}
	for _, platform := range []string{"Android", "iPhone", "iPad", "Windows", "Macintosh", "Linux"} {
		if strings.Contains(ua, platform) {
			return name + " " + platform
		}
	}
	return name
}

func newSession(r *http.Request) (store.Session, string) {
	token := randomToken()
	now := time.Now()
	return store.Session{ID: "s_" + rand.Text(), Hash: digest(token), Device: device(r), Created: now.UnixMilli(), Expires: now.Add(lifetime).Unix()}, token
}

func validName(name string) bool {
	return name != "" && utf8.RuneCountInString(name) <= 64 && !strings.ContainsFunc(name, unicode.IsControl)
}

func (p *BrowserProvider) Current(r *http.Request) (store.User, error) {
	c, err := r.Cookie(cookieName(r))
	if err != nil || c.Value == "" {
		return store.User{}, fault.Unauthorized
	}
	return p.Lookup(digest(c.Value))
}

func (p *BrowserProvider) Update(u store.User, name string) (store.User, error) {
	name = strings.TrimSpace(name)
	if !validName(name) {
		return store.User{}, fault.BadInput
	}
	next, err := p.Rename(u.ID, name)
	next.SessionID = u.SessionID
	return next, err
}

func (p *BrowserProvider) Session(w http.ResponseWriter, r *http.Request, name string) (store.User, error) {
	u, err := p.Current(r)
	name = strings.TrimSpace(name)
	if err == nil {
		return p.Update(u, name)
	}
	if !errors.Is(err, fault.Unauthorized) {
		return store.User{}, err
	}
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || p.adminToken == "" || subtle.ConstantTimeCompare([]byte(token), []byte(p.adminToken)) != 1 {
		return store.User{}, fault.Unauthorized
	}
	return p.login(w, r, name, false)
}

func (p *BrowserProvider) login(w http.ResponseWriter, r *http.Request, name string, master bool) (store.User, error) {
	if !validName(name) {
		return store.User{}, fault.BadInput
	}
	session, token := newSession(r)
	u, err := p.Sessions.Login(name, master, session)
	if err == nil {
		setCookie(w, r, token)
	}
	return u, err
}

func (p *BrowserProvider) Logout(w http.ResponseWriter, r *http.Request, u store.User) error {
	if u.SessionID != "" {
		if err := p.Sessions.Logout(u.SessionID); err != nil {
			return err
		}
	}
	setCookie(w, r, "")
	return nil
}

func (p *BrowserProvider) Apply(r *http.Request, name, verifier string) (store.Application, bool, error) {
	name = strings.TrimSpace(name)
	v, err := base64.RawURLEncoding.Strict().DecodeString(verifier)
	if !validName(name) || err != nil || len(v) != sha256.Size || len(verifier) != 43 {
		return store.Application{}, false, fault.BadInput
	}
	return p.Request(name, access.Client(access.Remote(r)), device(r), v)
}

func (p *BrowserProvider) Poll(w http.ResponseWriter, r *http.Request, id, secret string) (string, store.User, error) {
	// Match Ir's app login: hash the base64url text, not the underlying random bytes.
	raw, err := base64.RawURLEncoding.Strict().DecodeString(secret)
	if err != nil || len(raw) != 32 || len(secret) != 43 || id == "" {
		return "", store.User{}, fault.Forbidden
	}
	proof := sha256.Sum256([]byte(secret))
	session, token := newSession(r)
	status, u, err := p.Sessions.Poll(id, proof[:], session)
	if err == nil && status == store.Approved {
		setCookie(w, r, token)
	}
	return status, u, err
}

func (p *BrowserProvider) Claim(w http.ResponseWriter, r *http.Request, name, token string) (store.User, error) {
	data, err := os.ReadFile(p.claimPath)
	if errors.Is(err, os.ErrNotExist) {
		return store.User{}, fault.AlreadyClaimed
	}
	if err != nil {
		return store.User{}, err
	}
	expected := strings.TrimSpace(string(data))
	if len(expected) != 43 || subtle.ConstantTimeCompare([]byte(token), []byte(expected)) != 1 {
		return store.User{}, fault.Forbidden
	}
	u, err := p.login(w, r, strings.TrimSpace(name), true)
	if err == nil {
		// The database compare-and-set is authoritative even if cleanup is interrupted.
		os.Remove(p.claimPath)
	}
	return u, err
}
