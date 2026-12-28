package access

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
)

type Need int

const (
	Channel Need = iota
	Member
	Admin
	Master
	Speak
)

func Check(u store.User, need Need, channel string) error {
	if u.ID == "" {
		return fault.Unauthorized
	}
	if need == Speak && u.Gagged {
		return fault.Forbidden
	}
	switch need {
	case Master:
		if u.Master {
			return nil
		}
	case Admin:
		if u.Admin || u.Master {
			return nil
		}
	case Channel, Member, Speak:
		if u.All || u.Admin || u.Master {
			return nil
		}
	}
	return fault.Forbidden
}

const saltSize = 16

func derive(password string, salt []byte) []byte {
	key, _ := pbkdf2.Key(sha256.New, password, salt, 600000, 32)
	return key
}

func Hash(password string) string {
	salt := make([]byte, saltSize)
	rand.Read(salt)
	return hex.EncodeToString(append(salt, derive(password, salt)...))
}

const window = 10 * time.Minute

type attempts struct {
	failures []time.Time
	blocked  time.Time
}

type Limiter struct {
	mu        sync.Mutex
	byKey     map[string]*attempts
	nextSweep time.Time
}

// Only a local reverse proxy can supply the final forwarded address.
func Remote(r *http.Request) string {
	remote, err := netip.ParseAddrPort(r.RemoteAddr)
	if err == nil && remote.Addr().Unmap().IsLoopback() {
		chain := r.Header.Get("X-Forwarded-For")
		last := strings.TrimSpace(chain[strings.LastIndexByte(chain, ',')+1:])
		if addr, err := netip.ParseAddr(last); err == nil {
			return addr.String()
		}
	}
	return r.RemoteAddr
}

func Client(remote string) string {
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		host = remote
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return host
	}
	addr = addr.Unmap()
	if addr.Is6() {
		return netip.PrefixFrom(addr, 64).Masked().String()
	}
	return addr.String()
}

func Matches(encoded, password string) bool {
	hash, err := hex.DecodeString(encoded)
	return err == nil && len(hash) == saltSize+32 && subtle.ConstantTimeCompare(derive(password, hash[:saltSize]), hash[saltSize:]) == 1
}

// Serialize only password checks, never WebSocket delivery or other room operations.
// An empty password is an authorization probe, not a failed verification.
func (l *Limiter) Verify(userID, remote, password string, check func(string) bool) error {
	if password == "" {
		return fault.WrongPassword
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if l.byKey == nil {
		l.byKey = map[string]*attempts{}
	}
	if !now.Before(l.nextSweep) {
		for key, a := range l.byKey {
			if !now.Before(a.blocked) && !a.failures[len(a.failures)-1].After(now.Add(-window)) {
				delete(l.byKey, key)
			}
		}
		l.nextSweep = now.Add(window)
	}
	keys := []string{"id:" + userID, "ip:" + Client(remote)}
	for _, key := range keys {
		if a := l.byKey[key]; a != nil && now.Before(a.blocked) {
			return fault.TooManyAttempts
		}
	}
	if check(password) {
		return nil
	}
	for _, key := range keys {
		a := l.byKey[key]
		if a == nil {
			a = &attempts{}
			l.byKey[key] = a
		}
		for len(a.failures) > 0 && !a.failures[0].After(now.Add(-window)) {
			a.failures = a.failures[1:]
		}
		a.failures = append(a.failures, now)
		if len(a.failures) >= 20 {
			a.blocked = now.Add(window)
		}
	}
	return fault.WrongPassword
}
