package api_test

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"tsuguspeak/internal/sounds"
	"tsuguspeak/internal/store"
)

func TestSoundPacks(t *testing.T) {
	f := setup(t)
	admin, member := f.login("Mira", true), f.login("Luna", false)
	pack := func(sound string) []byte {
		var buf bytes.Buffer
		z := zip.NewWriter(&buf)
		for name, body := range map[string]string{"pack.json": `{"name":"铃铛"}`, "mic_on.ogg": sound} {
			w, _ := z.Create(name)
			w.Write([]byte(body))
		}
		z.Close()
		return buf.Bytes()
	}
	const at = "/v1/internal/sounds"
	member.picture("PUT", at+"/bell", "application/zip", pack("OggS one"), 403)
	member.picture("GET", at, "", nil, 403)
	member.failure("internal/sounds.use", obj{"id": "bell"}, 403, "no_permission")
	admin.picture("PUT", at+"/bell", "application/zip", []byte("no"), 422)
	admin.picture("PUT", at+"/bell", "application/zip", make([]byte, sounds.MaxPack+1), 413)
	admin.failure("internal/sounds.use", obj{"id": "bell"}, 404, "not_found")
	admin.picture("PUT", at+"/bell", "application/zip", pack("OggS one"), 200)

	settings := func() (s store.Settings) {
		decode(t, member.voice("settings.get", obj{}), &s)
		return
	}
	if s := settings(); s.SoundPack != "" {
		t.Fatal("a pack sent is not in use yet")
	}
	admin.call("internal/sounds.use", obj{"id": "bell"}, "", 200)
	one := settings()
	url := one.Sounds["mic_on"]
	if one.SoundPack != "bell" || url == "" {
		t.Fatalf("settings %+v", one)
	}
	body, h := member.picture("GET", url, "", nil, 200)
	if string(body) != "OggS one" || !strings.Contains(h.Get("Cache-Control"), "immutable") || h.Get("Content-Type") != "audio/ogg" {
		t.Fatalf("sound %q %v", body, h)
	}
	f.browser().picture("GET", url, "", nil, 401)

	// The one in use replaced, or changed in its folder, is heard anew by all.
	admin.picture("PUT", at+"/bell", "application/zip", pack("OggS two"), 200)
	two := settings().Sounds["mic_on"]
	if two == "" || two == url {
		t.Fatalf("replaced: %s", two)
	}
	if err := os.WriteFile(filepath.Join(f.dir, "sounds", "packs", "bell", "mention.ogg"), []byte("OggS @"), 0600); err != nil {
		t.Fatal(err)
	}
	admin.picture("GET", at, "", nil, 200)
	if settings().Sounds["mention"] == "" {
		t.Fatal("a file put in the folder is not heard")
	}
	member.picture("DELETE", at+"/bell", "", nil, 403)
	admin.picture("DELETE", at+"/bell", "", nil, 200)
	if s := settings(); s.SoundPack != "" || len(s.Sounds) != 0 {
		t.Fatalf("deleted: %+v", s)
	}
}
