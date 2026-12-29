package timeline_test

import (
	"bytes"
	"testing"

	"tsuguspeak/internal/timeline"
)

func TestSilenceRuns(t *testing.T) {
	for _, size := range []int{1, 50, 255, 256, timeline.Points} {
		src := make([]byte, size)
		packed := timeline.Encode(src)
		if len(packed) != 2*((size+254)/255) {
			t.Fatalf("%d silent samples took %d bytes", size, len(packed))
		}
		dst := bytes.Repeat([]byte{255}, size)
		n, err := timeline.Decode(dst, packed)
		if n != size || err != nil || !bytes.Equal(dst, src) {
			t.Fatalf("silent run of %d: %d, %v", size, n, err)
		}
	}
	var p [timeline.MaxPacket]byte
	n, err := timeline.Decode(p[:], []byte{0, 2, 255, 42, 0, 46})
	if err != nil || n != 50 || p[2] != 255 || p[3] != 42 || !timeline.Silent(p[4:]) {
		t.Fatal("speech after a silent run moved")
	}
	for _, bad := range [][]byte{{0}, {0, 0}, {0, 51}, {1, 0, 50}, {0, 50, 1}} {
		if _, err := timeline.Decode(p[:], bad); err == nil {
			t.Fatalf("accepted malformed run %v", bad)
		}
	}
}
