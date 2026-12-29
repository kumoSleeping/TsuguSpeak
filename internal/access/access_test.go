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

		// While one password hash is running, an already-blocked caller must fail
		// immediately without waiting behind it.
		for range 20 {
			verify("blocked", "198.51.100.1:1", "guess", fault.WrongPassword)
		}
		entered := make(chan struct{})
		release := make(chan struct{})
		done := make(chan error, 1)
		go func() {
			done <- l.Verify("other", "198.51.100.2:2", "room", func(string) bool {
				close(entered)
				<-release
				return true
			})
		}()
		<-entered
		if err := l.Verify("blocked", "198.51.100.1:1", "room", func(string) bool {
			t.Fatal("blocked caller should not hash")
			return false
		}); !errors.Is(err, fault.TooManyAttempts) {
			t.Fatalf("got %v, want TooManyAttempts", err)
		}
		close(release)
		if err := <-done; err != nil {
			t.Fatalf("in-flight verify: %v", err)
		}
	})
}
