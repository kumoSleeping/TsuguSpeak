package client

import (
	"log"
	"sync"

	"github.com/ebitengine/purego"
)

// WebKitGTK can expose mediaDevices with peer connections still disabled.
// MyGo v0.10 exposes the GtkWindow but no individual WebKit settings.
func enableAudio(window uintptr) {
	if visit := webkit(); visit != nil && window != 0 {
		visit(window)
	}
}

var webkitLib = sync.OnceValue(func() uintptr {
	lib, err := purego.Dlopen("libwebkit2gtk-4.1.so.0", purego.RTLD_LAZY)
	if err != nil {
		lib, err = purego.Dlopen("libwebkit2gtk-4.0.so.37", purego.RTLD_LAZY)
		if err != nil {
			return 0
		}
	}
	return lib
})

var webkit = sync.OnceValue(func() func(uintptr) {
	lib := webkitLib()
	if lib == 0 {
		return nil
	}
	var containerType, viewType func() uintptr
	var isA func(uintptr, uintptr) int32
	var children, settings func(uintptr) uintptr
	var childAt func(uintptr, uint32) uintptr
	var free func(uintptr)
	var setWebRTC func(uintptr, int32)
	symbols := map[string]any{
		"gtk_container_get_type": &containerType, "webkit_web_view_get_type": &viewType,
		"g_type_check_instance_is_a": &isA, "gtk_container_get_children": &children,
		"g_list_nth_data": &childAt, "g_list_free": &free,
		"webkit_web_view_get_settings": &settings, "webkit_settings_set_enable_webrtc": &setWebRTC,
	}
	for symbol, to := range symbols {
		fn, err := purego.Dlsym(lib, symbol)
		if err != nil {
			log.Printf("WebKitGTK: %v", err)
			return nil
		}
		purego.RegisterFunc(to, fn)
	}
	container, view := containerType(), viewType()
	var visit func(uintptr)
	visit = func(widget uintptr) {
		if isA(widget, view) != 0 {
			setWebRTC(settings(widget), 1)
			return
		}
		if isA(widget, container) == 0 {
			return
		}
		list := children(widget)
		defer free(list)
		for n := uint32(0); ; n++ {
			child := childAt(list, n)
			if child == 0 {
				break
			}
			visit(child)
		}
	}
	return visit
})
