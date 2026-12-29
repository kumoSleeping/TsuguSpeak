package main

import (
	"encoding/binary"
	"io"
	"os"

	"tsuguspeak/desktop/internal/loopback"
)

const frameBytes = loopback.Channels * 2

func wavHeader(size uint32) []byte {
	h := make([]byte, 44)
	le := binary.LittleEndian
	copy(h, "RIFF")
	le.PutUint32(h[4:], size+36)
	copy(h[8:], "WAVEfmt ")
	le.PutUint32(h[16:], 16)
	le.PutUint16(h[20:], 1)
	le.PutUint16(h[22:], loopback.Channels)
	le.PutUint32(h[24:], loopback.Rate)
	le.PutUint32(h[28:], loopback.Rate*frameBytes)
	le.PutUint16(h[32:], frameBytes)
	le.PutUint16(h[34:], 16)
	copy(h[36:], "data")
	le.PutUint32(h[40:], size)
	return h
}

type wavFile struct {
	f    *os.File
	size uint32
	buf  []byte
}

func createWAV(path string) (*wavFile, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	w := &wavFile{f: f}
	if _, err = f.Write(wavHeader(0)); err != nil {
		w.discard()
		return nil, err
	}
	return w, nil
}

func (w *wavFile) write(samples []int16) error {
	n := len(samples) * 2
	if cap(w.buf) < n {
		w.buf = make([]byte, n)
	}
	w.buf = w.buf[:n]
	if _, err := binary.Encode(w.buf, binary.LittleEndian, samples); err != nil {
		return err
	}
	if _, err := w.f.Write(w.buf); err != nil {
		return err
	}
	w.size += uint32(n)
	return nil
}

func (w *wavFile) discard() {
	if w.f == nil {
		return
	}
	w.f.Close()
	_ = os.Remove(w.f.Name())
	w.f = nil
}

func (w *wavFile) finish() error {
	if _, err := w.f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if _, err := w.f.Write(wavHeader(w.size)); err != nil {
		return err
	}
	if err := w.f.Close(); err != nil {
		return err
	}
	w.f = nil
	return nil
}
