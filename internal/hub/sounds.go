package hub

import (
	"maps"

	"tsuguspeak/internal/access"
	"tsuguspeak/internal/store"
)

// SetSounds has everyone hear pack id, files by event. None: the built-in sounds.
func (h *Hub) SetSounds(u store.User, id string, files map[string]string) (store.Settings, error) {
	if err := access.Check(u, access.Admin, ""); err != nil {
		return store.Settings{}, err
	}
	return h.setSounds(func(string) bool { return true }, id, files)
}

// SoundsChanged brings what is heard up to date when pack id is the one in use. No files: it is gone.
func (h *Hub) SoundsChanged(id string, files map[string]string) error {
	next := id
	if len(files) == 0 {
		next = ""
	}
	_, err := h.setSounds(func(now string) bool { return now == id && id != "" }, next, files)
	return err
}

func (h *Hub) setSounds(when func(now string) bool, id string, files map[string]string) (store.Settings, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	cfg := h.settings
	if !when(cfg.SoundPack) || cfg.SoundPack == id && maps.Equal(cfg.Sounds, files) {
		return cfg, nil
	}
	cfg.SoundPack, cfg.Sounds = id, files
	return h.saveSettings(cfg, nil)
}
