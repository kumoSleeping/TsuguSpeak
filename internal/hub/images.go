package hub

import (
	"tsuguspeak/internal/access"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
)

func (h *Hub) Avatar(owner string) (store.Avatar, error) {
	return h.db.Avatar(owner)
}

func (h *Hub) SetAvatar(u store.User, img store.Image) error {
	if err := h.active(u); err != nil {
		return err
	}
	return h.db.Apply(store.Change{Avatar: store.NewAvatar(u.ID, img)})
}

func (h *Hub) SetFace(u store.User, img store.Image) (string, error) {
	if err := access.Check(u, access.Admin, ""); err != nil {
		return "", err
	}
	a := store.NewAvatar(store.ServerFace, img)
	h.mu.Lock()
	defer h.mu.Unlock()
	cfg := h.settings
	cfg.Face = store.AvatarURL(a.Owner, a.Version)
	_, err := h.saveSettings(cfg, a)
	return cfg.Face, err
}

func (h *Hub) SetChannelFace(u store.User, id string, img store.Image) (store.Channel, error) {
	if err := h.CanEdit(u, id); err != nil {
		return store.Channel{}, err
	}
	a := store.NewAvatar(store.ChannelFace(id), img)
	h.mu.Lock()
	defer h.mu.Unlock()
	c, ok := h.channels[id]
	if !ok {
		return store.Channel{}, fault.NotFound
	}
	c.Avatar = store.AvatarURL(a.Owner, a.Version)
	return h.saveChannel(c, store.Change{Avatar: a})
}

func (h *Hub) CanEdit(u store.User, id string) error {
	return access.Check(u, access.Member, id)
}

func (h *Hub) CanUpload(u store.User, id string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	_, err := h.speaker(u, id)
	return err
}

func (h *Hub) Upload(u store.User, id string, img store.Image) (string, error) {
	// The sender can move or be muted during the upload.
	if err := h.CanUpload(u, id); err != nil {
		return "", err
	}
	if err := h.active(u); err != nil {
		return "", err
	}
	return h.db.Upload(id, u.ID, img)
}

func (h *Hub) ChatImage(u store.User, room, id string) (store.Image, error) {
	allowed, err := h.readableRoom(u, room)
	if err != nil {
		return store.Image{}, err
	}
	if !allowed {
		return store.Image{}, fault.NotFound
	}
	img, err := h.db.ChatImage(room, id, u.ID)
	if err != nil {
		return store.Image{}, err
	}
	if allowed, err = h.readableRoom(u, room); err != nil {
		return store.Image{}, err
	}
	if !allowed {
		return store.Image{}, fault.NotFound
	}
	return img, nil
}
