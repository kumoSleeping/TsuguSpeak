//go:build !windows || (!amd64 && !arm64)

package loopback

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

func (native) Info() Capability {
	c := Capability{Platform: runtime.GOOS, Status: "planned"}
	switch runtime.GOOS {
	case "darwin":
		c.Backend = "Core Audio Process Tap"
		c.Detail = "requires macOS 14.2+"
		if b, err := exec.Command("/usr/bin/sw_vers", "-productVersion").Output(); err == nil {
			c.Detail += "; detected macOS " + strings.TrimSpace(string(b))
		}
	case "linux":
		c.Backend = "PipeWire Monitor"
		c.Detail = "no default PipeWire socket detected"
		if dir := os.Getenv("XDG_RUNTIME_DIR"); dir != "" {
			if f, err := os.Stat(filepath.Join(dir, "pipewire-0")); err == nil && f.Mode()&os.ModeSocket != 0 {
				c.Detail = "default PipeWire socket detected"
			}
		}
	default:
		c.Status = "unavailable"
		c.Detail = "no backend for " + runtime.GOOS + "/" + runtime.GOARCH
	}
	return c
}

func (native) Applications(context.Context) ([]App, error)               { return nil, ErrUnsupported }
func (native) Capture(context.Context, Target, func(Packet) error) error { return ErrUnsupported }
