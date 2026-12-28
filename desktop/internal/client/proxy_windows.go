package client

import (
	"os"
	"strings"
)

// WebView2 reads the additional arguments when the environment is created.
// Switching during a call never recreates a running browser.
var browserDirect, externalDirect bool

func webProxy(direct, startup bool) string {
	const key = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"
	if startup {
		args := os.Getenv(key)
		browserDirect = strings.Contains(" "+args+" ", " --no-proxy-server ")
		externalDirect = browserDirect
		if direct && !browserDirect {
			browserDirect = os.Setenv(key, strings.TrimSpace(args+" --no-proxy-server")) == nil
		}
	}
	if externalDirect && !direct {
		return "系统指定网页直连"
	}
	if direct != browserDirect {
		return "重启客户端后生效"
	}
	return ""
}
