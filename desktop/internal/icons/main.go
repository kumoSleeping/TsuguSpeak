// Command icons generates the checked-in desktop assets. Run make icons in
// desktop after editing the launcher's brand.svg. No icon tools are required.
package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"log"
	"os"

	"github.com/egoist/mygo/ui"
)

const cmd = "cmd/tsuguspeak-desktop/"

func write(name string, data []byte) {
	if err := os.WriteFile(name, data, 0644); err != nil {
		log.Fatal(err)
	}
}

func encode(img image.Image) []byte {
	var b bytes.Buffer
	if err := (&png.Encoder{CompressionLevel: png.BestCompression}).Encode(&b, img); err != nil {
		log.Fatal(err)
	}
	return b.Bytes()
}

func main() {
	data, err := os.ReadFile("internal/client/home/brand.svg")
	if err != nil {
		log.Fatal(err)
	}
	mark := ui.MustParseSVG(data)
	render := func(n int) *image.RGBA { return mark.Image(n, n, nil) }
	write("internal/client/icons/window.png", encode(render(128)))

	// The menu bar tints a monochrome template. Cut the white letters out.
	tray := render(36)
	for i := 0; i < len(tray.Pix); i += 4 {
		a, r := int(tray.Pix[i+3]), int(tray.Pix[i])
		tray.Pix[i], tray.Pix[i+1], tray.Pix[i+2] = 0, 0, 0
		tray.Pix[i+3] = byte(min(a, (a-r)*255/(255-0x22)))
	}
	write("internal/client/icons/template.png", encode(tray))

	// Match the 824/1024 artwork grid used by the Iridium Dock icon.
	mac := func(size, margin int) []byte {
		img := image.NewRGBA(image.Rect(0, 0, size, size))
		draw.Draw(img, img.Bounds().Inset(margin), render(size-2*margin), image.Point{}, draw.Src)
		return encode(img)
	}
	write("internal/client/icons/dock.png", mac(256, 25))
	picture := mac(1024, 100)
	icns := []byte("icns....ic10....")
	binary.BigEndian.PutUint32(icns[4:], uint32(len(picture)+16))
	binary.BigEndian.PutUint32(icns[12:], uint32(len(picture)+8))
	write(cmd+"icon.icns", append(icns, picture...))

	sizes := []int{16, 20, 24, 32, 40, 48, 64, 128, 256}
	frames := make([][]byte, len(sizes))
	for i, s := range sizes {
		frames[i] = encode(render(s))
	}
	for _, arch := range []struct {
		name           string
		machine, reloc uint16
	}{{"amd64", 0x8664, 3}, {"arm64", 0xaa64, 2}} {
		write(fmt.Sprintf(cmd+"rsrc_windows_%s.syso", arch.name), rsrcObject(arch.machine, arch.reloc, sizes, frames))
	}
}
