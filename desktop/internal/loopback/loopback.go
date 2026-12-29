// Package loopback reads rendered audio. It never opens a microphone or
// forwards the captured samples to a call.
package loopback

import (
	"context"
	"errors"
	"os"
	"time"
)

const (
	Rate     = 48000
	Channels = 2
)

var ErrUnsupported = errors.New("process loopback unavailable")

// Capability describes the local backend without starting an audio stream.
type Capability struct {
	Platform string `json:"platform"`
	Backend  string `json:"backend"`
	Status   string `json:"status"` // supported, try, unavailable or planned
	Build    uint32 `json:"build,omitempty"`
	Detail   string `json:"detail,omitempty"`
}

type App struct {
	PID   uint32 `json:"pid"`
	Name  string `json:"name"`
	Title string `json:"title"`
	// For a browser's audio subprocess the visible window may belong to a parent.
	WindowPID uint32 `json:"window_pid,omitempty"`
}

type Mode uint8

const (
	Application Mode = iota + 1 // include the selected process and its children
	Reference                   // exclude the local client tree from the system render mix
)

type Target struct {
	Mode Mode
	// Required for Application. In Reference mode zero means this process.
	// A separate helper can pass the client's PID to exclude its entire tree.
	PID uint32
}

func (t Target) selection() (pid uint32, exclude bool, err error) {
	switch t.Mode {
	case Application:
		if t.PID == 0 {
			return 0, false, errors.New("select an application PID")
		}
		return t.PID, false, nil
	case Reference:
		if t.PID == 0 {
			t.PID = uint32(os.Getpid())
		}
		return t.PID, true, nil
	default:
		return 0, false, errors.New("select a capture mode")
	}
}

// Packet contains interleaved signed 16-bit stereo at Rate. Samples are valid
// only during the callback. Timestamp is the first frame's monotonic capture
// time, not wall time. Zero with TimestampError means it cannot be aligned.
type Packet struct {
	Samples                               []int16
	Timestamp                             time.Duration
	Silent, Discontinuity, TimestampError bool
}

// Source implementations serialize calls to receive for each stream.
// Capture blocks until cancellation or an error. The callback should enqueue
// work quickly and may stop capture by returning an error.
type Source interface {
	Info() Capability
	Applications(context.Context) ([]App, error)
	Capture(context.Context, Target, func(Packet) error) error
}

type native struct{}

func New() Source { return native{} }
