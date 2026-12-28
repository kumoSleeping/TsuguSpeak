package api

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/gif"
	_ "image/jpeg"
	_ "image/png"
)

// Match Ir's pixel bounds and only run one full decode at a time on the small server.
var decodeSlot = make(chan struct{}, 1)

func dimensions(data []byte, kind string) (int, int, bool) {
	if kind == "image/webp" {
		return webpDimensions(data)
	}
	if kind != "image/png" && kind != "image/jpeg" && kind != "image/gif" {
		return 0, 0, false
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || !validSize(cfg.Width, cfg.Height) {
		return 0, 0, false
	}
	decodeSlot <- struct{}{}
	defer func() { <-decodeSlot }()
	if kind == "image/gif" {
		if !boundedGIF(data) {
			return 0, 0, false
		}
		_, err = gif.DecodeAll(bytes.NewReader(data))
	} else {
		_, _, err = image.Decode(bytes.NewReader(data))
	}
	return cfg.Width, cfg.Height, err == nil
}

const maxPixels = 40_000_000

func validSize(w, h int) bool {
	return w > 0 && h > 0 && w <= 12000 && h <= 12000 && w*h <= maxPixels
}

// DecodeConfig bounds the logical canvas, but DecodeAll also allocates
// every frame. Walk GIF sub-blocks first to bound total indexed pixels.
func boundedGIF(data []byte) bool {
	palette := func(flags byte) int {
		if flags&0x80 == 0 {
			return 0
		}
		return 3 << (1 + (flags & 7))
	}
	if len(data) < 13 {
		return false
	}
	remaining := maxPixels
	frames := 0
	for pos := 13 + palette(data[10]); pos < len(data); {
		switch data[pos] {
		case 0x3b:
			return pos == len(data)-1 && frames > 0
		case 0x21:
			pos += 2 // extension label, followed by data sub-blocks
		case 0x2c:
			if len(data)-pos < 11 {
				return false
			}
			w, h := int(binary.LittleEndian.Uint16(data[pos+5:])), int(binary.LittleEndian.Uint16(data[pos+7:]))
			frames++
			if !validSize(w, h) || frames > 1000 || w*h > remaining {
				return false
			}
			remaining -= w * h
			pos += 11 + palette(data[pos+9]) // descriptor, local palette and LZW code size
		default:
			return false
		}
		for pos < len(data) {
			n := int(data[pos])
			pos++
			if n == 0 {
				break
			}
			pos += n
		}
	}
	return false
}

func le24(b []byte) int { return int(b[0]) | int(b[1])<<8 | int(b[2])<<16 }

// WebP is served verbatim. Validate its RIFF framing, static VP8/VP8L
// dimensions and optional extended canvas before leaving pixel decoding to the browser.
func webpDimensions(data []byte) (int, int, bool) {
	le := binary.LittleEndian
	if len(data) < 20 || string(data[:4]) != "RIFF" || string(data[8:12]) != "WEBP" || le.Uint32(data[4:]) != uint32(len(data)-8) {
		return 0, 0, false
	}
	var width, height, canvasW, canvasH int
	for rest := data[12:]; len(rest) > 0; {
		if len(rest) < 8 {
			return 0, 0, false
		}
		name := string(rest[:4])
		n := le.Uint32(rest[4:])
		if n == 0 || n > uint32(len(rest)-8) {
			return 0, 0, false
		}
		part := rest[8 : 8+n]
		rest = rest[8+n:]
		if n%2 != 0 {
			if len(rest) == 0 || rest[0] != 0 {
				return 0, 0, false
			}
			rest = rest[1:]
		}
		switch name {
		case "VP8X":
			if canvasW != 0 || width != 0 || len(part) != 10 || part[0]&0xc3 != 0 {
				return 0, 0, false
			}
			canvasW, canvasH = 1+le24(part[4:]), 1+le24(part[7:])
		case "VP8 ":
			if width != 0 || len(part) <= 10 || part[0]&0x11 != 0x10 || string(part[3:6]) != "\x9d\x01\x2a" {
				return 0, 0, false
			}
			if size := le24(part) >> 5; size == 0 || size > len(part)-10 {
				return 0, 0, false
			}
			width = int(le.Uint16(part[6:]) & 0x3fff)
			height = int(le.Uint16(part[8:]) & 0x3fff)
		case "VP8L":
			if width != 0 || len(part) <= 5 || part[0] != 0x2f || part[4]&0xe0 != 0 {
				return 0, 0, false
			}
			bits := le.Uint32(part[1:])
			width, height = 1+int(bits&0x3fff), 1+int((bits>>14)&0x3fff)
		case "ALPH", "ICCP", "EXIF", "XMP ":
			if canvasW == 0 {
				return 0, 0, false
			}
		default:
			return 0, 0, false
		}
	}
	return width, height, validSize(width, height) && (canvasW == 0 || width == canvasW && height == canvasH)
}
