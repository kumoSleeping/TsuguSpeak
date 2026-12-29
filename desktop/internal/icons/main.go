// Command icons builds the checked-in desktop icons from assets/.
// Run "make icons" in desktop. For the other clients, run
// "go run ./internal/icons -export DIR" to also export the small PNGs.
package main

import (
	"bytes"
	"encoding/binary"
	"flag"
	"fmt"
	"image"
	"image/png"
	"log"
	"math"
	"os"
	"path/filepath"

	"golang.org/x/image/draw"
)

const cmd = "cmd/tsuguspeak-desktop/"

func read(name string) image.Image {
	f, err := os.Open("internal/icons/assets/" + name + ".png")
	if err != nil {
		log.Fatal(err)
	}
	defer f.Close()
	img, err := png.Decode(f)
	if err != nil {
		log.Fatal(err)
	}
	return img
}

func write(name string, data []byte) {
	if err := os.WriteFile(name, data, 0644); err != nil {
		log.Fatal(err)
	}
}

func render(src image.Image, size, margin int, round bool) []byte {
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	r := img.Bounds().Inset(margin)
	draw.CatmullRom.Scale(img, r, src, src.Bounds(), draw.Src, nil)
	if round {
		// Smooth the outer pixel without changing the source colors.
		radius := float64(r.Dx()) * .225
		for y := r.Min.Y; y < r.Max.Y; y++ {
			dy := max(0, radius-float64(min(y-r.Min.Y, r.Max.Y-y-1))-.5)
			if dy == 0 {
				continue
			}
			for x := r.Min.X; x < r.Max.X; x++ {
				dx := max(0, radius-float64(min(x-r.Min.X, r.Max.X-x-1))-.5)
				if dx == 0 {
					continue
				}
				coverage := min(1, max(0, radius+.5-math.Hypot(dx, dy)))
				i := img.PixOffset(x, y)
				if coverage == 0 {
					clear(img.Pix[i : i+4])
				} else {
					img.Pix[i+3] = byte(float64(img.Pix[i+3])*coverage + .5)
				}
			}
		}
	}
	var b bytes.Buffer
	if err := (&png.Encoder{CompressionLevel: png.BestCompression}).Encode(&b, img); err != nil {
		log.Fatal(err)
	}
	return b.Bytes()
}

func main() {
	export := flag.String("export", "", "directory for the Web and Android launch images")
	flag.Parse()
	master, badge := read("icon-master"), read("favicon-badge")
	portrait := func(n int) []byte { return render(master, n, 0, true) }
	small := func(n int) []byte { return render(badge, n, 0, false) }
	write("internal/client/home/brand.png", portrait(84))
	write("internal/client/icons/window.png", portrait(128))
	write("internal/client/icons/tray.png", small(64))
	write("internal/client/icons/template.png", render(read("tray-badge"), 36, 0, false))

	// Keep the 824/1024 artwork grid in both Finder and the Dock.
	write("internal/client/icons/dock.png", render(master, 256, 25, true))
	picture := render(master, 1024, 100, true)
	icns := []byte("icns....ic10....")
	binary.BigEndian.PutUint32(icns[4:], uint32(len(picture)+16))
	binary.BigEndian.PutUint32(icns[12:], uint32(len(picture)+8))
	write(cmd+"icon.icns", append(icns, picture...))

	sizes := []int{16, 20, 24, 32, 40, 48, 64, 128, 256}
	frames := make([][]byte, len(sizes))
	for i, s := range sizes {
		if s < 48 {
			frames[i] = small(s)
		} else {
			frames[i] = portrait(s)
		}
	}
	for _, arch := range []struct {
		name           string
		machine, reloc uint16
	}{
		{"amd64", 0x8664, 3}, {"arm64", 0xaa64, 2},
	} {
		write(fmt.Sprintf(cmd+"rsrc_windows_%s.syso", arch.name), rsrcObject(arch.machine, arch.reloc, sizes, frames))
	}
	if *export != "" {
		write(filepath.Join(*export, "tsuguspeak-144.png"), portrait(144))
		write(filepath.Join(*export, "brand-192.png"), portrait(192))
	}
}
