// Package timeline represents voice activity as unsigned peak levels. No
// samples of the underlying audio, transcripts or names are stored.
package timeline

import (
	"bytes"
	"errors"
	"time"
)

const (
	Step         = 100 // milliseconds
	Points       = 600
	Minute       = Points * Step
	MaxPacket    = 50
	MaxBins      = 600
	DefaultBins  = 280
	DefaultHours = 24
	MaxHours     = 720
)

func ValidHours(n int) bool {
	switch n {
	case 0, 1, 6, DefaultHours, 168, MaxHours:
		return true
	}
	return false
}

func Cutoff(now time.Time, hours int) int64 {
	return now.Add(-time.Duration(hours) * time.Hour).UnixMilli()
}

// A non-zero byte is a peak. A zero and its following byte describe a
// run of silence. Only stored minutes omit trailing silence.
func Encode(src []byte) []byte {
	dst := make([]byte, 0, len(src))
	for len(src) > 0 {
		if src[0] != 0 {
			dst = append(dst, src[0])
			src = src[1:]
			continue
		}
		n := 1
		for n < len(src) && n < 255 && src[n] == 0 {
			n++
		}
		dst = append(dst, 0, byte(n))
		src = src[n:]
	}
	return dst
}

var errPacket = errors.New("invalid timeline run")

// Decode into a bounded destination, checking the expanded size before
// every write. A short stored block has an implicit silent suffix.
func Decode(dst, src []byte) (int, error) {
	clear(dst)
	pos := 0
	for len(src) > 0 {
		if pos == len(dst) {
			return 0, errPacket
		}
		if src[0] != 0 {
			dst[pos] = src[0]
			pos++
			src = src[1:]
			continue
		}
		if len(src) < 2 || src[1] == 0 || int(src[1]) > len(dst)-pos {
			return 0, errPacket
		}
		pos += int(src[1])
		src = src[2:]
	}
	return pos, nil
}

func Silent(p []byte) bool { return len(bytes.Trim(p, "\x00")) == 0 }

type Window struct {
	From int64 `json:"from"`
	To   int64 `json:"to"`
	Bins int   `json:"bins"`
}

func (w Window) Valid() bool {
	return w.Bins >= 1 && w.Bins <= MaxBins && w.From >= 0 && w.To > w.From &&
		w.To <= 1<<53 && w.To-w.From <= MaxHours*3600000
}

// Fold maps a half-open time interval to fixed-width bins. Keep the
// timestamp origin of the requested viewport even when part has expired.
func (w Window) Fold(out []byte, block int64, raw []byte, since int64) {
	for i, v := range raw {
		if v == 0 {
			continue
		}
		at := block + int64(i)*Step
		if at >= w.To {
			break
		}
		if at < since || at < w.From {
			continue
		}
		bin := (at - w.From) * int64(w.Bins) / (w.To - w.From)
		out[bin] = max(out[bin], v)
	}
}

type Track struct {
	UserID string
	Peaks  []byte
}

type Page struct {
	Tracks []Track
	Next   string
}
