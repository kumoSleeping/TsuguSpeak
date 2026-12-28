package hotkey

import "syscall"

func keyState() (func(Action) bool, func()) {
	get := syscall.NewLazyDLL("user32.dll").NewProc("GetAsyncKeyState")
	if get.Find() != nil {
		return nil, nil
	}
	down := func(key uintptr) bool {
		state, _, _ := get.Call(key)
		return state&0x8000 != 0
	}
	return func(action Action) bool {
		key := uintptr(0x20)
		if action == Toggle {
			key = 0x4d
		}
		return down(key) && down(0x11) && down(0x10)
	}, nil
}
