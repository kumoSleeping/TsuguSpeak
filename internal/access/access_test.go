package access_test

import (
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/fault"
)

func TestPasswordAttemptLimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var l access.Limiter
		calls := 0
		check := func(p string) bool { calls++; return p == "room" }
		verify := func(user, addr, password string, want error) {
			t.Helper()
			if err := l.Verify(user, addr, password, check); !errors.Is(err, want) {
				t.Fatalf("got %v, want %v", err, want)
			}
		}
		const a = "[2001:db8::1]:3000"
		verify("member", a, "", fault.WrongPassword)
		for range 20 {
			verify("member", a, "guess", fault.WrongPassword)
		}
		verify("member", "192.0.2.1:30", "room", fault.TooManyAttempts)
		verify("other", "[2001:db8::2]:3001", "room", fault.TooManyAttempts)
		if calls != 20 {
			t.Fatalf("hashed %d times for 20 attempts", calls)
		}
		<-time.After(10 * time.Minute)
		verify("member", a, "room", nil)
	})
}
