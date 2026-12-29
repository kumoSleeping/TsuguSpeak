package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"

	"tsuguspeak/desktop/internal/loopback"
)

type sampleSource struct {
	loopback.Source
	end error
}

func (s sampleSource) Capture(_ context.Context, target loopback.Target, receive func(loopback.Packet) error) error {
	if target.Mode != loopback.Application || target.PID != 35 {
		return errors.New("wrong capture target")
	}
	samples := []int16{-32768, 16384, 0, 0}
	if err := receive(loopback.Packet{Samples: samples, Discontinuity: true}); err != nil {
		return err
	}
	clear(samples)
	if err := receive(loopback.Packet{Samples: samples, Silent: true}); err != nil {
		return err
	}
	return s.end
}

// A frame contains both channels. Reported levels, silence duration and
// saved PCM must agree even if the source reuses its buffer.
func TestProbePCM(t *testing.T) {
	path := filepath.Join(t.TempDir(), "capture.wav")
	target := loopback.Target{Mode: loopback.Application, PID: 35}
	s, err := measure(t.Context(), sampleSource{}, target, time.Second, path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if s.Frames != 4 || s.SilentFrames != 2 || s.Discontinuities != 1 || s.Peak != 1 || math.Abs(s.RMS-math.Sqrt(1.25/8)) > 1e-10 {
		t.Fatalf("invalid metrics: %+v", s)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	u32 := binary.LittleEndian.Uint32
	u16 := binary.LittleEndian.Uint16
	if len(b) != 60 || string(b[:4]) != "RIFF" || u32(b[4:]) != 52 || string(b[8:16]) != "WAVEfmt " || u16(b[20:]) != 1 ||
		u16(b[22:]) != 2 || u32(b[24:]) != 48000 || u32(b[28:]) != 192000 || u16(b[34:]) != 16 ||
		string(b[36:40]) != "data" || u32(b[40:]) != 16 || !bytes.Equal(b[44:], []byte{0, 128, 0, 64, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0}) {
		t.Fatal("unexpected WAV format or interleaving")
	}
	if _, err := measure(t.Context(), sampleSource{}, target, time.Second, path, nil); !errors.Is(err, os.ErrExist) {
		t.Fatal("existing recording would be overwritten")
	}
}

func TestFailedStreamLeavesNoRecording(t *testing.T) {
	path := filepath.Join(t.TempDir(), "partial.wav")
	lost := errors.New("playback stopped")
	_, err := measure(t.Context(), sampleSource{end: lost}, loopback.Target{Mode: loopback.Application, PID: 35}, time.Second, path, nil)
	if !errors.Is(err, lost) {
		t.Fatalf("missing stream error: %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("partial recording left behind")
	}
}
