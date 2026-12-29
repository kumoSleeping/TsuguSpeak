//go:build !windows

package main

import "tsuguspeak/desktop/internal/loopback"

func play([]byte) error { return loopback.ErrUnsupported }
