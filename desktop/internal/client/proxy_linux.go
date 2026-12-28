package client

import "github.com/ebitengine/purego"

func webProxy(direct, startup bool) string {
	if startup {
		return ""
	}
	// All WebViews in this application use the default WebKit context.
	lib := webkitLib()
	const unsupported = "仅对连接检查生效"
	if lib == 0 {
		return unsupported
	}
	var current func() uintptr
	var manager func(uintptr) uintptr
	var set func(uintptr, int32, uintptr)
	for name, dest := range map[string]any{
		"webkit_web_context_get_default":                         &current,
		"webkit_web_context_get_website_data_manager":            &manager,
		"webkit_website_data_manager_set_network_proxy_settings": &set,
	} {
		f, err := purego.Dlsym(lib, name)
		if err != nil {
			return unsupported
		}
		purego.RegisterFunc(dest, f)
	}
	store := manager(current())
	if store == 0 {
		return unsupported
	}
	var mode int32 // WEBKIT_NETWORK_PROXY_MODE_DEFAULT
	if direct {
		mode = 1
	} // WEBKIT_NETWORK_PROXY_MODE_NO_PROXY
	set(store, mode, 0)
	return ""
}
