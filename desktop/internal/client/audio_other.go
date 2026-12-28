//go:build !linux

package client

// WKWebView and WebView2 enable peer connections by default.
func enableAudio(uintptr) {}
