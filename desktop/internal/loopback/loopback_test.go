package loopback

import (
	"os"
	"testing"
)

// Do not let an absent selection widen a single-app stream to system audio.
func TestCaptureScope(t *testing.T) {
	for _, c := range []struct {
		target  Target
		pid     uint32
		exclude bool
	}{
		{Target{Mode: Application, PID: 123}, 123, false},
		{Target{Mode: Reference}, uint32(os.Getpid()), true},
		{Target{Mode: Reference, PID: 456}, 456, true},
	} {
		pid, exclude, err := c.target.selection()
		if err != nil || pid != c.pid || exclude != c.exclude {
			t.Errorf("scope %+v became pid=%d exclude=%t: %v", c.target, pid, exclude, err)
		}
	}
	for _, target := range []Target{{}, {Mode: Application}, {PID: 12}} {
		if _, _, err := target.selection(); err == nil {
			t.Errorf("accepted incomplete target %+v", target)
		}
	}
}
