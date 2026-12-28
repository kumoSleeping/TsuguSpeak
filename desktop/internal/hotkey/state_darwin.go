package hotkey

import "github.com/ebitengine/purego"

func keyState() (func(Action) bool, func()) {
	lib, err := purego.Dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", purego.RTLD_LAZY)
	if err != nil {
		return nil, nil
	}
	fn, err := purego.Dlsym(lib, "CGEventSourceKeyState")
	if err != nil {
		purego.Dlclose(lib)
		return nil, nil
	}
	var down func(int32, uint16) bool
	purego.RegisterFunc(&down, fn)
	return func(action Action) bool {
		// Combined session state, M or space and either control and shift key.
		key := uint16(49)
		if action == Toggle {
			key = 46
		}
		return down(0, key) && (down(0, 59) || down(0, 62)) && (down(0, 56) || down(0, 60))
	}, func() { purego.Dlclose(lib) }
}
