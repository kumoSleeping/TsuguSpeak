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
	"sync"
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
	End(sessionID string) error
	Apply(*http.Request, string, string) (store.Application, bool, error)
	Poll(http.ResponseWriter, *http.Request, string, string) (string, store.User, error)
	Claim(http.ResponseWriter, *http.Request, string, string) (store.User, error)
	Requests() (store.Queue, error)
	Decide(string, bool, string, store.User) (store.Application, error)
	Gate(bool) error
	Members(string) ([]store.MemberInfo, error)
	SetRole(string, string, bool) (store.User, error)
	Revoke(store.User, string, string) error
	Issue(store.User, string) (string, int64, error)
	Peek(string) (store.User, error)
	Redeem(http.ResponseWriter, *http.Request, string, string) (store.User, error)
	PasswordLogin(http.ResponseWriter, *http.Request, string, string) (store.User, error)
	SetPassword(store.User, string) error
	HasPassword(string) (bool, error)
}

type BrowserProvider struct {
	store.Sessions
	adminToken string
	claimPath  string
	passwords  access.Limiter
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

// End drops a session without touching the cookie, for a browser that now holds another.
func (p *BrowserProvider) End(sessionID string) error {
	return p.Sessions.Logout(sessionID)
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

const linkLifetime = 24 * time.Hour

// Issue makes a one-time login for a member, or an invitation when target is empty.
// The caller has already decided that u may issue it.
func (p *BrowserProvider) Issue(u store.User, target string) (string, int64, error) {
	token := randomToken()
	expires := time.Now().Add(linkLifetime).Unix()
	err := p.IssueLink(store.Link{Hash: digest(token), UserID: target, IssuedBy: u.ID, IssuerSession: u.SessionID, Expires: expires})
	return token, expires, err
}

func (p *BrowserProvider) Peek(token string) (store.User, error) {
	return p.PeekLink(digest(token))
}

func (p *BrowserProvider) Redeem(w http.ResponseWriter, r *http.Request, token, name string) (store.User, error) {
	name = strings.TrimSpace(name)
	if name != "" && !validName(name) {
		return store.User{}, fault.BadInput
	}
	session, cookie := newSession(r)
	u, err := p.RedeemLink(digest(token), name, session)
	if err == nil {
		setCookie(w, r, cookie)
	}
	return u, err
}

func (p *BrowserProvider) PasswordLogin(w http.ResponseWriter, r *http.Request, name, password string) (store.User, error) {
	name = strings.TrimSpace(name)
	if !validName(name) || password == "" || len(password) > maxPassword {
		return store.User{}, fault.WrongLogin
	}
	id, hash, err := p.Password(name)
	if err != nil {
		return store.User{}, err
	}
	// Failures are counted by name and by client, and cost the same, whether or not the name exists.
	if id == "" {
		hash = nobody()
	}
	err = p.passwords.Verify(name, access.Remote(r), password, func(s string) bool { return access.Matches(hash, s) && id != "" })
	if errors.Is(err, fault.WrongPassword) {
		return store.User{}, fault.WrongLogin
	}
	if err != nil {
		return store.User{}, err
	}
	session, cookie := newSession(r)
	u, err := p.Enter(id, session)
	if err == nil {
		setCookie(w, r, cookie)
	}
	return u, err
}

// nobody is the hash an unknown name is checked against.
var nobody = sync.OnceValue(func() string { return access.Hash(randomToken()) })

// Meant to be convenient rather than strong: these are voice room accounts.
const minPassword, maxPassword = 4, 128

func (p *BrowserProvider) SetPassword(u store.User, password string) error {
	if password == "" {
		return p.Sessions.SetPassword(u.ID, "")
	}
	if utf8.RuneCountInString(password) < minPassword {
		return fault.WeakPassword
	}
	if len(password) > maxPassword {
		return fault.BadInput
	}
	return p.Sessions.SetPassword(u.ID, access.Hash(password))
}
