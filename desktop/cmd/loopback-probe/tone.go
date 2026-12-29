package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"os"
	"time"

	"tsuguspeak/desktop/internal/loopback"
)

// The diagnostic emits one fixed calibration frequency. Look for it in
// 100 ms windows, independently of the level of other desktop sounds.
const period = loopback.Rate / 1000

func calibrationWAV() []byte {
	const frames = loopback.Rate
	wav := append(wavHeader(frames*frameBytes), make([]byte, frames*frameBytes)...)
	for i := range frames {
		level := float64(min(i, frames-1-i, 480)) / 480
		value := int16(1036 * level * math.Sin(2*math.Pi*float64(i%period)/period))
		for ch := range loopback.Channels {
			binary.LittleEndian.PutUint16(wav[44+i*frameBytes+2*ch:], uint16(value))
		}
	}
	return wav
}

type detector struct {
	n              int
	sin, cos, peak float64
}

func (d *detector) add(samples []int16) {
	for i := 0; i < len(samples); i += loopback.Channels {
		amplitude := (float64(samples[i]) + float64(samples[i+1])) / 65536
		s, c := math.Sincos(2 * math.Pi * float64(d.n%period) / period)
		d.sin += s * amplitude
		d.cos += c * amplitude
		d.n++
		if d.n == loopback.Rate/10 {
			d.peak = max(d.peak, 2*math.Hypot(d.sin, d.cos)/float64(d.n))
			d.n, d.sin, d.cos = 0, 0, 0
		}
	}
}

func selfTest(parent context.Context, source loopback.Source) error {
	info := source.Info()
	if info.Status != "supported" && info.Status != "try" {
		return loopback.ErrUnsupported
	}
	fmt.Fprintln(os.Stderr, "Playing a one-second 1 kHz test tone. No audio will be saved.")
	type result struct {
		Stats stats   `json:"audio"`
		Tone  float64 `json:"tone_amplitude"`
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	var included, excluded result
	done := make(chan error, 2)
	measureTone := func(target loopback.Target, r *result) {
		var d detector
		s, err := measure(ctx, source, target, 3*time.Second, "", d.add)
		r.Stats, r.Tone = s, d.peak
		done <- err
	}
	go measureTone(loopback.Target{Mode: loopback.Application, PID: uint32(os.Getpid())}, &included)
	go measureTone(loopback.Target{Mode: loopback.Reference}, &excluded)
	select {
	case err := <-done:
		cancel()
		<-done
		if err == nil {
			return errors.New("capture ended before playback")
		}
		return err
	case <-time.After(800 * time.Millisecond):
		if err := play(calibrationWAV()); err != nil {
			cancel()
			<-done
			<-done
			return err
		}
	}
	err := errors.Join(<-done, <-done, parent.Err())
	ok := err == nil && included.Tone > 0.0003 && excluded.Tone < included.Tone/10
	if e := printJSON(map[string]any{"included": included, "excluded": excluded, "passed": ok}); e != nil {
		return e
	}
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("tone isolation not confirmed; check playback volume and retry without other sounds")
	}
	return nil
}
