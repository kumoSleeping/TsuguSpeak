// Package sounds reads and keeps sound packs: a folder of a pack.json and audio files, each named
// by what it is heard for. What a pack has no file for keeps the built-in sound.
package sounds

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"

	"tsuguspeak/internal/fault"
)

const (
	// MaxPack is a zip's largest size; MaxFile that of one sound in it.
	MaxPack = 2 << 20
	MaxFile = 300 << 10

	metaMax    = 16 << 10
	nameMax    = 16
	entriesMax = 64
	packsMax   = 32
)

// Events are what a sound may be heard for, which is the name of its file.
var Events = []string{
	"mic_on", "mic_off", "snd_on", "snd_off", "self_join", "self_leave",
	"peer_join", "peer_leave", "ptt_on", "ptt_off", "mention",
	"conn_lost", "conn_back",
}

var (
	idRE  = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
	types = map[string]string{".ogg": "audio/ogg", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".webm": "audio/webm"}
)

// Pack is what is said of one. Files has the address of each sound, by event.
type Pack struct {
	ID    string            `json:"id"`
	Name  string            `json:"name"`
	Files map[string]string `json:"files"`
}

// Ignored is a file that is not taken, and why.
type Ignored struct {
	File   string `json:"file"`
	Reason string `json:"reason"`
}

// Sound is one file as it is served.
type Sound struct {
	Body          []byte
	MIME, Version string
}

type content struct {
	Pack
	meta    []byte
	sounds  map[string]Sound // by file name
	ignored []Ignored
}

func bad(message string) error {
	return &fault.Kind{Status: 422, Code: "bad_pack", Message: message}
}

// Shelf is the folder of packs. Files put there by hand count as those sent to it.
type Shelf struct {
	Dir string
	mu  sync.Mutex
}

// List reads every pack there; a folder that is none is left out.
func (s *Shelf) List() ([]Pack, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	packs := []Pack{}
	entries, err := os.ReadDir(s.Dir)
	if errors.Is(err, fs.ErrNotExist) {
		return packs, nil
	}
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if len(packs) == packsMax {
			break
		}
		if !e.IsDir() || !idRE.MatchString(e.Name()) {
			continue
		}
		if c, err := s.read(e.Name()); err == nil {
			packs = append(packs, c.Pack)
		}
	}
	return packs, nil
}

func (s *Shelf) read(id string) (*content, error) {
	if !idRE.MatchString(id) {
		return nil, fault.NotFound
	}
	// A link in the folder leads nowhere out of it.
	root, err := os.OpenRoot(filepath.Join(s.Dir, id))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, fault.NotFound
	}
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return from(id, root.FS())
}

// Pack is the one named id.
func (s *Shelf) Pack(id string) (Pack, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, err := s.read(id)
	if err != nil {
		return Pack{}, err
	}
	return c.Pack, nil
}

// Sound is a file of a pack, by its name there.
func (s *Shelf) Sound(id, file string) (Sound, error) {
	ext := path.Ext(file)
	if types[ext] == "" || !slices.Contains(Events, strings.TrimSuffix(file, ext)) || !idRE.MatchString(id) {
		return Sound{}, fault.NotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	root, err := os.OpenRoot(filepath.Join(s.Dir, id))
	if err != nil {
		return Sound{}, fault.NotFound
	}
	defer root.Close()
	sound, why := take(root.FS(), file)
	if why != "" {
		return Sound{}, fault.NotFound
	}
	return sound, nil
}

// Put keeps the pack in a zip as id, in the place of one there.
func (s *Shelf) Put(id string, archive []byte) (Pack, []Ignored, error) {
	if !idRE.MatchString(id) {
		return Pack{}, nil, fault.BadInput
	}
	z, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		return Pack{}, nil, bad("不是有效的 zip 文件")
	}
	if len(z.File) > entriesMax {
		return Pack{}, nil, bad("音声包里的文件过多")
	}
	c, err := from(id, z)
	if err != nil {
		return Pack{}, nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err = os.MkdirAll(s.Dir, 0700); err != nil {
		return Pack{}, nil, err
	}
	if entries, _ := os.ReadDir(s.Dir); len(entries) >= packsMax {
		if _, err = os.Stat(filepath.Join(s.Dir, id)); err != nil {
			return Pack{}, nil, bad("音声包数量已达上限")
		}
	}
	// Written whole beside it, then put in its place.
	next, err := os.MkdirTemp(s.Dir, ".new-*")
	if err != nil {
		return Pack{}, nil, err
	}
	defer os.RemoveAll(next)
	if err = os.WriteFile(filepath.Join(next, "pack.json"), c.meta, 0600); err != nil {
		return Pack{}, nil, err
	}
	for name, sound := range c.sounds {
		if err = os.WriteFile(filepath.Join(next, name), sound.Body, 0600); err != nil {
			return Pack{}, nil, err
		}
	}
	place := filepath.Join(s.Dir, id)
	old := next + ".old"
	if err = os.Rename(place, old); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return Pack{}, nil, err
	}
	if err = os.Rename(next, place); err != nil {
		os.Rename(old, place)
		return Pack{}, nil, err
	}
	os.RemoveAll(old)
	return c.Pack, c.ignored, nil
}

func (s *Shelf) Delete(id string) error {
	if !idRE.MatchString(id) {
		return fault.NotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return os.RemoveAll(filepath.Join(s.Dir, id))
}

// from reads a pack at the top of fsys, or in the one folder there. A file that will not do is
// left out and said, the rest taken.
func from(id string, fsys fs.FS) (*content, error) {
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return nil, bad("无法读取音声包")
	}
	if !slices.ContainsFunc(entries, func(e fs.DirEntry) bool { return e.Name() == "pack.json" }) {
		var dirs []string
		for _, e := range entries {
			if e.IsDir() && !strings.HasPrefix(e.Name(), ".") && e.Name() != "__MACOSX" {
				dirs = append(dirs, e.Name())
			}
		}
		if len(dirs) != 1 {
			return nil, bad("缺少 pack.json")
		}
		if fsys, err = fs.Sub(fsys, dirs[0]); err != nil {
			return nil, err
		}
		if entries, err = fs.ReadDir(fsys, "."); err != nil {
			return nil, bad("无法读取音声包")
		}
	}
	c := &content{Pack: Pack{ID: id, Files: map[string]string{}}, sounds: map[string]Sound{}, ignored: []Ignored{}}
	if c.meta, err = read(fsys, "pack.json", metaMax); err != nil {
		return nil, bad("缺少 pack.json")
	}
	var meta struct {
		Name string `json:"name"`
	}
	if json.Unmarshal(c.meta, &meta) != nil {
		return nil, bad("pack.json 格式有误")
	}
	c.Name = strings.Join(strings.Fields(meta.Name), " ")
	if n := utf8.RuneCountInString(c.Name); n == 0 || n > nameMax {
		return nil, bad(fmt.Sprintf("pack.json 的 name 需为 1 至 %d 字", nameMax))
	}
	for _, e := range entries {
		name := e.Name()
		if name == "pack.json" || strings.HasPrefix(name, ".") {
			continue
		}
		event := strings.TrimSuffix(name, path.Ext(name))
		why := ""
		var sound Sound
		switch {
		case e.IsDir() || !slices.Contains(Events, event):
			why = "文件名不在清单中"
		case c.Files[event] != "":
			why = "同名声音已有一个"
		default:
			sound, why = take(fsys, name)
		}
		if why != "" {
			c.ignored = append(c.ignored, Ignored{name, why})
			continue
		}
		c.sounds[name] = sound
		c.Files[event] = "/v1/internal/sounds/" + id + "/" + name + "?v=" + sound.Version
	}
	if len(c.Files) == 0 {
		if len(c.ignored) > 0 {
			return nil, bad(c.ignored[0].File + "：" + c.ignored[0].Reason)
		}
		return nil, bad("音声包里没有声音")
	}
	return c, nil
}

func take(fsys fs.FS, name string) (Sound, string) {
	kind := types[path.Ext(name)]
	if kind == "" {
		return Sound{}, "只支持 ogg、mp3、wav、webm"
	}
	body, err := read(fsys, name, MaxFile)
	if errors.Is(err, errLarge) {
		return Sound{}, fmt.Sprintf("超过 %d KB", MaxFile>>10)
	}
	if err != nil {
		return Sound{}, "无法读取"
	}
	if !audio(body, kind) {
		return Sound{}, "内容与扩展名不符"
	}
	sum := sha256.Sum256(body)
	return Sound{Body: body, MIME: kind, Version: hex.EncodeToString(sum[:8])}, ""
}

var errLarge = errors.New("too large")

// read takes no more than most bytes, whatever size the file says it has.
func read(fsys fs.FS, name string, most int64) ([]byte, error) {
	f, err := fsys.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() {
		return nil, fs.ErrInvalid
	}
	data, err := io.ReadAll(io.LimitReader(f, most+1))
	if err == nil && int64(len(data)) > most {
		err = errLarge
	}
	return data, err
}

func audio(b []byte, kind string) bool {
	switch kind {
	case "audio/ogg":
		return bytes.HasPrefix(b, []byte("OggS"))
	case "audio/wav":
		return len(b) > 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WAVE"
	case "audio/webm":
		return bytes.HasPrefix(b, []byte{0x1a, 0x45, 0xdf, 0xa3})
	}
	return bytes.HasPrefix(b, []byte("ID3")) || len(b) > 2 && b[0] == 0xff && b[1]&0xe0 == 0xe0
}
