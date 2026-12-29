package sounds_test

import (
	"archive/zip"
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/sounds"
)

func pack(t *testing.T, files ...[2]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	z := zip.NewWriter(&buf)
	for _, f := range files {
		w, err := z.Create(f[0])
		if err != nil {
			t.Fatal(err)
		}
		w.Write([]byte(f[1]))
	}
	z.Close()
	return buf.Bytes()
}

const (
	meta = `{"name":"木鱼"}`
	ogg  = "OggS sound"
)

func TestPut(t *testing.T) {
	dir := t.TempDir()
	s := &sounds.Shelf{Dir: filepath.Join(dir, "sounds", "packs")}
	big := string(append([]byte("OggS"), make([]byte, sounds.MaxFile)...))
	p, ignored, err := s.Put("wood", pack(t,
		[2]string{"wood/pack.json", meta}, [2]string{"wood/mic_on.ogg", ogg}, [2]string{"wood/mic_on.wav", ogg},
		[2]string{"wood/mic_off.mp3", ogg}, [2]string{"wood/snd_on.ogg", big}, [2]string{"wood/readme.txt", "x"},
		[2]string{"__MACOSX/x", "x"}))
	if err != nil {
		t.Fatal(err)
	}
	if p.Name != "木鱼" || len(p.Files) != 1 || p.Files["mic_on"] == "" {
		t.Fatalf("pack %+v", p)
	}
	var left []string
	for _, i := range ignored {
		left = append(left, i.File)
	}
	if want := []string{"mic_off.mp3", "mic_on.wav", "readme.txt", "snd_on.ogg"}; !slices.Equal(left, want) {
		t.Fatalf("ignored %v", ignored)
	}
	if got, err := s.Sound("wood", "mic_on.ogg"); err != nil || string(got.Body) != ogg || got.MIME != "audio/ogg" {
		t.Fatalf("sound %+v %v", got, err)
	}

	// Replaced whole: what the new one has not is gone, and nothing is left beside it.
	if p, _, err = s.Put("wood", pack(t, [2]string{"pack.json", meta}, [2]string{"mention.ogg", ogg})); err != nil || len(p.Files) != 1 {
		t.Fatalf("replace %+v %v", p, err)
	}
	if entries, _ := os.ReadDir(s.Dir); len(entries) != 1 {
		t.Fatalf("left behind: %v", entries)
	}
	if err = s.Delete("wood"); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Pack("wood"); !errors.Is(err, fault.NotFound) {
		t.Fatalf("deleted: %v", err)
	}
}

func TestRefused(t *testing.T) {
	s := &sounds.Shelf{Dir: t.TempDir()}
	many := make([][2]string, 65)
	for i := range many {
		many[i] = [2]string{string(rune('a'+i%26)) + string(rune('a'+i/26)), "x"}
	}
	for name, data := range map[string][]byte{
		"not a zip": []byte("no"),
		"no json":   pack(t, [2]string{"mic_on.ogg", ogg}),
		"bad json":  pack(t, [2]string{"pack.json", "{"}, [2]string{"mic_on.ogg", ogg}),
		"no name":   pack(t, [2]string{"pack.json", "{}"}, [2]string{"mic_on.ogg", ogg}),
		"no sound":  pack(t, [2]string{"pack.json", meta}),
		"many":      pack(t, many...),
	} {
		var k *fault.Kind
		if _, _, err := s.Put("x", data); !errors.As(err, &k) || k.Code != "bad_pack" {
			t.Errorf("%s: %v", name, err)
		}
	}
	for _, id := range []string{"", "..", "A", "a/b", ".new"} {
		if _, _, err := s.Put(id, pack(t, [2]string{"pack.json", meta}, [2]string{"mic_on.ogg", ogg})); err == nil {
			t.Errorf("id %q taken", id)
		}
		if s.Delete(id) == nil {
			t.Errorf("id %q deleted", id)
		}
	}
	if entries, _ := os.ReadDir(s.Dir); len(entries) != 0 {
		t.Fatalf("written: %v", entries)
	}

	// A name that climbs out is only ever its last part, written in the pack's own folder.
	up := filepath.Dir(s.Dir)
	before, _ := os.ReadDir(up)
	s.Put("x", pack(t, [2]string{"pack.json", meta}, [2]string{"../mic_on.ogg", ogg}, [2]string{"/etc/mention.ogg", ogg}))
	if after, _ := os.ReadDir(up); len(after) != len(before) {
		t.Fatalf("written outside: %v", after)
	}
}

// A folder put there by hand is a pack too; a link in it leads nowhere out of it.
func TestFolder(t *testing.T) {
	dir := t.TempDir()
	s := &sounds.Shelf{Dir: filepath.Join(dir, "packs")}
	os.MkdirAll(filepath.Join(s.Dir, "bell"), 0700)
	os.MkdirAll(filepath.Join(s.Dir, "none"), 0700)
	os.WriteFile(filepath.Join(dir, "secret.ogg"), []byte(ogg), 0600)
	os.WriteFile(filepath.Join(s.Dir, "bell", "pack.json"), []byte(meta), 0600)
	os.WriteFile(filepath.Join(s.Dir, "bell", "mention.wav"), []byte("RIFF0000WAVEfmt "), 0600)
	if err := os.Symlink(filepath.Join(dir, "secret.ogg"), filepath.Join(s.Dir, "bell", "mic_on.ogg")); err != nil {
		t.Skip(err)
	}
	packs, err := s.List()
	if err != nil || len(packs) != 1 || packs[0].ID != "bell" || len(packs[0].Files) != 1 {
		t.Fatalf("list %+v %v", packs, err)
	}
	if _, err = s.Sound("bell", "mic_on.ogg"); err == nil {
		t.Fatal("a link out of the folder was served")
	}
	for _, name := range []string{"../../secret.ogg", "pack.json", "mention.ogg"} {
		if _, err = s.Sound("bell", name); err == nil {
			t.Fatalf("%s served", name)
		}
	}
}
