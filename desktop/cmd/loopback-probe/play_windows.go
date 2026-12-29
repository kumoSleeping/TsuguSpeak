//go:build windows

package main

import (
	"errors"
	"syscall"
	"unsafe"
)

func play(wav []byte) error {
	const memoryNoDefault = 0x0004 | 0x0002
	sound := syscall.NewLazyDLL("winmm.dll").NewProc("PlaySoundW")
	if err := sound.Find(); err != nil {
		return err
	}
	r, _, _ := sound.Call(uintptr(unsafe.Pointer(&wav[0])), 0, memoryNoDefault)
	if r == 0 {
		return errors.New("PlaySoundW failed")
	}
	return nil
}
