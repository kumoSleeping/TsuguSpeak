package hotkey

import (
	"os"

	"github.com/ebitengine/purego"
)

func keyState() (func(Action) bool, func()) {
	// The Wayland portal used by MyGo v0.10 exposes activation only.
	if os.Getenv("WAYLAND_DISPLAY") != "" || os.Getenv("DISPLAY") == "" {
		return nil, nil
	}
	lib, err := purego.Dlopen("libX11.so.6", purego.RTLD_LAZY)
	if err != nil {
		return nil, nil
	}
	var open func(uintptr) uintptr
	var closeDisplay func(uintptr) int32
	var code func(uintptr, uintptr) uint8
	var query func(uintptr, *[32]byte) int32
	purego.RegisterLibFunc(&open, lib, "XOpenDisplay")
	purego.RegisterLibFunc(&closeDisplay, lib, "XCloseDisplay")
	purego.RegisterLibFunc(&code, lib, "XKeysymToKeycode")
	purego.RegisterLibFunc(&query, lib, "XQueryKeymap")
	display := open(0)
	if display == 0 {
		purego.Dlclose(lib)
		return nil, nil
	}
	space, m := code(display, 0x20), code(display, 0x6d)
	ctrlL, ctrlR := code(display, 0xffe3), code(display, 0xffe4)
	shiftL, shiftR := code(display, 0xffe1), code(display, 0xffe2)
	return func(action Action) bool {
		var keys [32]byte
		if query(display, &keys) == 0 {
			return false
		}
		down := func(k uint8) bool { return k != 0 && keys[k/8]&(1<<(k%8)) != 0 }
		key := space
		if action == Toggle {
			key = m
		}
		return down(key) && (down(ctrlL) || down(ctrlR)) && (down(shiftL) || down(shiftR))
	}, func() { closeDisplay(display); purego.Dlclose(lib) }
}
