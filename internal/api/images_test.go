package api_test

import (
	"bytes"
	"context"
	"encoding/hex"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket/wsjson"
	"tsuguspeak/internal/hub"
	"tsuguspeak/internal/store"
)

func picture(t *testing.T, kind string) []byte {
	t.Helper()
	var buf bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 4, 3))
	var err error
	switch kind {
	case "image/gif":
		pal := color.Palette{color.Black, color.White}
		a := image.NewPaletted(img.Bounds(), pal)
		b := image.NewPaletted(img.Bounds(), pal)
		b.SetColorIndex(1, 1, 1)
		err = gif.EncodeAll(&buf, &gif.GIF{Image: []*image.Paletted{a, b}, Delay: []int{10, 10}})
	case "image/png":
		err = png.Encode(&buf, img)
	case "image/jpeg":
		err = jpeg.Encode(&buf, img, nil)
	case "image/webp":
		// A lossless 3x2 WebP, including its RIFF padding.
		data, err := hex.DecodeString("524946461c000000574542505650384c0f0000002f024000000710d1fffe0722a2ff0100")
		if err != nil {
			t.Fatal(err)
		}
		return data
	default:
		t.Fatal("unknown image type")
	}
	if err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func (c *client) picture(method, url, mime string, data []byte, status int) ([]byte, http.Header) {
	c.t.Helper()
	req, err := http.NewRequest(method, c.url+url, bytes.NewReader(data))
	if err != nil {
		c.t.Fatal(err)
	}
	if mime != "" {
		req.Header.Set("Content-Type", mime)
	}
	res, err := c.http.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		c.t.Fatal(err)
	}
	if res.StatusCode != status {
		c.t.Fatalf("%s %s: got %d, want %d", method, url, res.StatusCode, status)
	}
	return b, res.Header
}

func (c *client) upload(id string, img []byte) string {
	c.t.Helper()
	b, _ := c.picture("POST", "/v1/internal/voice.upload?channel_id="+id, "image/png", img, 200)
	var v struct{ URL string }
	decode(c.t, b, &v)
	if !strings.HasPrefix(v.URL, "/v1/internal/") {
		c.t.Fatal("expected local URL")
	}
	return v.URL
}

func TestProfileAndServerImages(t *testing.T) {
	f := setup(t)
	guest, a, b := f.browser(), f.claim(), f.login("user", false)
	const face = "/v1/internal/face"
	const avatar = "/v1/internal/me.avatar"
	img := picture(t, "image/png")
	guest.picture("PUT", avatar, "image/png", img, 401)
	b.picture("PUT", face, "image/png", img, 403)
	b.picture("DELETE", face, "", nil, 403)
	b.failure("internal/voice.settings.update", obj{"server_name": "oops"}, 403, "no_permission")
	a.voice("settings.update", obj{"server_name": "Studio"})
	raw, _ := a.picture("PUT", face, "image/png", img, 200)
	var settings store.Settings
	decode(t, raw, &settings)
	if !strings.HasPrefix(settings.Face, face+"?v=") {
		t.Fatal("missing versioned server icon")
	}
	icon, headers := guest.picture("GET", settings.Face, "", nil, 200)
	if !bytes.Equal(icon, img) || headers.Get("Content-Type") != "image/png" || headers.Get("ETag") == "" {
		t.Fatal("public icon mismatch")
	}
	var snapshot hub.Snapshot
	decode(t, b.voice("state", obj{}), &snapshot)
	if snapshot.Settings.ServerName != "Studio" || snapshot.Settings.Face != settings.Face {
		t.Fatal("server profile missing from snapshot")
	}
	var guilds struct{ Data []struct{ Name string } }
	decode(t, b.call("guild.list", obj{}, "", 200), &guilds)
	if len(guilds.Data) != 1 || guilds.Data[0].Name != "Studio" {
		t.Fatal("stale guild name")
	}

	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	b.voice("join", obj{"channel_id": "one"})
	ws := a.connect(ctx)
	if _, _, err := ws.Read(ctx); err != nil {
		t.Fatal(err)
	}
	b.call("internal/me.update", obj{"name": "  Guest  "}, "", 200)
	var ev struct {
		Op   string
		Data hub.Presence
	}
	if err := wsjson.Read(ctx, ws, &ev); err != nil || ev.Op != "presence.updated" || ev.Data.ID != b.user.ID || ev.Data.Name != "Guest" || ev.Data.ChannelID != "one" {
		t.Fatalf("profile broadcast: %+v %v", ev, err)
	}
	b.failure("internal/me.update", obj{"name": "  "}, 400, "bad_input")
	var result struct{ User store.User }
	var previous string
	for _, mime := range []string{"image/png", "image/jpeg", "image/webp"} {
		data := picture(t, mime)
		body, _ := b.picture("PUT", avatar, mime, data, 200)
		decode(t, body, &result)
		url := result.User.Avatar
		if url == previous || !strings.HasPrefix(url, "/v1/internal/users/"+b.user.ID+"/avatar?v=") {
			t.Fatal("unchanged avatar URL")
		}
		previous = url
		guest.picture("GET", url, "", nil, 401)
		got, headers := a.picture("GET", url, "", nil, 200)
		if headers.Get("Content-Type") != mime || !bytes.Equal(got, data) || headers.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatal("unexpected avatar response")
		}
		decode(t, b.voice("state", obj{}), &snapshot)
		if snapshot.Me.Avatar != url || snapshot.Me.Name != "Guest" {
			t.Fatal("stale current user")
		}
	}
	var members struct{ Members []store.MemberInfo }
	decode(t, a.call("internal/members", nil, "", 200), &members)
	var found bool
	for _, u := range members.Members {
		if u.ID == b.user.ID && u.Avatar == previous {
			found = true
		}
	}
	if !found {
		t.Fatal("member list missing avatar")
	}
	body, _ := b.picture("DELETE", avatar, "", nil, 200)
	decode(t, body, &result)
	if result.User.Avatar != "" {
		t.Fatal("stale avatar")
	}
	a.picture("GET", previous, "", nil, 404)
	a.picture("DELETE", face, "", nil, 200)
	guest.picture("GET", face, "", nil, 404)
}

func TestChannelPictures(t *testing.T) {
	f := setup(t)
	guest, a, b := f.browser(), f.claim(), f.login("user", false)
	img := picture(t, "image/png")
	var group store.Channel
	decode(t, a.call("channel.create", obj{"guild_id": "default", "data": obj{"type": store.Category, "name": "Games"}}, "", 200), &group)
	for _, id := range []string{"one", group.ID} {
		url := "/v1/internal/channels/" + id + "/avatar"
		guest.picture("PUT", url, "image/png", img, 401)
		b.picture("PUT", url, "image/png", []byte("not a picture"), 422)
		raw, _ := b.picture("PUT", url, "image/png", img, 200)
		var c store.Channel
		decode(t, raw, &c)
		if c.ID != id || !strings.HasPrefix(c.Avatar, url+"?v=") {
			t.Fatalf("channel picture: %+v", c)
		}
		guest.picture("GET", c.Avatar, "", nil, 401)
		if got, _ := a.picture("GET", c.Avatar, "", nil, 200); !bytes.Equal(got, img) {
			t.Fatal("channel picture mismatch")
		}
		// An edit keeps the picture.
		decode(t, b.call("channel.update", obj{"channel_id": id, "data": obj{"name": "Renamed"}}, "", 200), &c)
		if c.Avatar == "" {
			t.Fatal("picture lost by an edit")
		}
	}
	a.picture("PUT", "/v1/internal/channels/missing/avatar", "image/png", img, 404)
	raw, _ := b.picture("DELETE", "/v1/internal/channels/one/avatar", "", nil, 200)
	var c store.Channel
	decode(t, raw, &c)
	if c.Avatar != "" {
		t.Fatal("stale channel picture")
	}
	a.picture("GET", "/v1/internal/channels/one/avatar", "", nil, 404)
	a.call("channel.delete", obj{"channel_id": group.ID}, "", 200)
	a.picture("GET", "/v1/internal/channels/"+group.ID+"/avatar", "", nil, 404)
}

func TestImageValidation(t *testing.T) {
	owner := setup(t).claim()
	owner.voice("join", obj{"channel_id": "one"})
	const avatar = "/v1/internal/me.avatar"
	const upload = "/v1/internal/voice.upload?channel_id=one"
	pngData := picture(t, "image/png")
	animation := picture(t, "image/gif")
	owner.picture("PUT", avatar, "image/gif", animation, 422)
	raw, _ := owner.picture("POST", upload, "image/gif", animation, 200)
	var saved struct{ URL string }
	decode(t, raw, &saved)
	got, _ := owner.picture("GET", saved.URL, "", nil, 200)
	if !bytes.Equal(got, animation) {
		t.Fatal("GIF lost its animation")
	}
	if got, h := owner.picture("GET", saved.URL+"/thumb", "", nil, 200); !bytes.Equal(got, animation) || h.Get("Content-Type") != "image/gif" {
		t.Fatal("preview lost GIF animation")
	}
	for _, kind := range []string{"image/webp", "image/png", "image/jpeg"} {
		img := picture(t, kind)
		raw, _ = owner.picture("POST", upload, kind, img, 200)
		decode(t, raw, &saved)
		if got, h := owner.picture("GET", saved.URL+"/thumb", "", nil, 200); !bytes.Equal(got, img) || h.Get("Content-Type") != kind {
			t.Fatalf("small %s changed", kind)
		}
	}
	owner.picture("POST", upload, "image/gif", animation[:len(animation)-1], 422)
	owner.picture("PUT", avatar, "image/png", make([]byte, 2<<20+1), 413)
	owner.picture("POST", upload, "image/png", make([]byte, 5<<20+1), 413)
	for _, tc := range []struct {
		mime string
		body []byte
	}{
		{"image/png", []byte("<svg/>")},
		{"image/svg+xml", []byte("<svg/>")},
		{"image/png", pngData[:len(pngData)/2]},
		{"image/jpeg", pngData},
		{"image/webp", []byte("RIFF0000WEBPVP8L")},
		{"image/webp", picture(t, "image/webp")[:24]},
	} {
		owner.picture("PUT", avatar, tc.mime, tc.body, 422)
		owner.picture("POST", upload, tc.mime, tc.body, 422)
	}
}

func TestRoomAttachmentReplyAndWithdrawal(t *testing.T) {
	f := setup(t)
	owner, a, b := f.claim(), f.login("A", false), f.login("B", false)
	img := picture(t, "image/png")
	const upload = "/v1/internal/voice.upload?channel_id=one"
	f.browser().picture("POST", upload, "image/png", img, 401)
	a.picture("POST", upload, "image/png", img, 409)
	room := obj{"channel_id": "one"}
	for _, c := range []*client{a, b} {
		c.voice("join", room)
	}
	var parent store.RoomLog
	decode(t, a.voice("chat.send", obj{"channel_id": "one", "text": "first"}), &parent)
	url := a.upload("one", img)
	b.picture("GET", url, "", nil, 404)
	b.failure("internal/voice.chat.send", obj{"channel_id": "one", "image_url": url}, 400, "bad_input")
	a.failure("internal/voice.chat.send", obj{"channel_id": "one", "image_url": "https://example.com/file.png"}, 400, "bad_input")
	a.voice("join", obj{"channel_id": "two"})
	for _, q := range []obj{
		{"channel_id": "two", "image_url": url},
		{"channel_id": "two", "text": "invalid", "reply_to": parent.ID},
	} {
		a.failure("internal/voice.chat.send", q, 400, "bad_input")
	}
	a.voice("join", room)
	var msg store.RoomLog
	decode(t, a.voice("chat.send", obj{"channel_id": "one", "image_url": url, "reply_to": parent.ID}), &msg)
	if msg.ImageURL != url || msg.ReplyTo != parent.ID || msg.ImageWidth != 4 || msg.ImageHeight != 3 {
		t.Fatalf("unexpected message: %+v", msg)
	}
	a.failure("internal/voice.chat.send", obj{"channel_id": "one", "image_url": url}, 400, "bad_input")
	entries := b.history("one")
	if last := entries[len(entries)-1]; last.ImageURL != url || last.ReplyTo != parent.ID || last.ID != msg.ID {
		t.Fatal("message not persisted")
	}
	f.browser().picture("GET", url, "", nil, 401)
	raw, headers := b.picture("GET", url, "", nil, 200)
	if !bytes.Equal(raw, img) || !strings.Contains(headers.Get("Cache-Control"), "no-store") {
		t.Fatal("incorrect protected image")
	}
	q := obj{"channel_id": "one", "id": msg.ID}
	b.failure("internal/voice.chat.delete", q, 403, "no_permission")
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	ws := b.connect(ctx)
	if _, _, err := ws.Read(ctx); err != nil {
		t.Fatal(err)
	}
	a.voice("chat.delete", q)
	var ev struct {
		Op   string
		Data hub.Deletion
	}
	if err := wsjson.Read(ctx, ws, &ev); err != nil || ev.Op != "log.deleted" || ev.Data.ChannelID != "one" || ev.Data.ID != msg.ID {
		t.Fatalf("deletion event: %+v %v", ev, err)
	}
	b.picture("GET", url, "", nil, 404)
	owner.voice("chat.delete", obj{"channel_id": "one", "id": parent.ID})
	a.failure("internal/voice.chat.send", obj{"channel_id": "one", "text": "stale", "reply_to": parent.ID}, 400, "bad_input")
	for _, e := range a.history("one") {
		if e.Kind == "chat" {
			t.Fatal("withdrawn message remained")
		}
	}
}

func TestRoomImageUsesCurrentLockAndMembership(t *testing.T) {
	f := setup(t)
	owner, a := f.claim(), f.login("A", false)
	owner.voice("join", obj{"channel_id": "one"})
	image := picture(t, "image/png")
	url := owner.upload("one", image)
	owner.voice("chat.send", obj{"channel_id": "one", "image_url": url, "text": "test"})
	a.picture("GET", url, "", nil, 200)
	owner.call("channel.update", obj{"channel_id": "one", "data": obj{"password": "test"}}, "", 200)
	a.picture("GET", url, "", nil, 404)
	a.voice("join", obj{"channel_id": "one", "password": "test"})
	a.picture("GET", url, "", nil, 200)
	a.voice("leave", obj{})
	a.picture("GET", url, "", nil, 404)
	owner.call("channel.delete", obj{"channel_id": "one"}, "", 200)
	owner.picture("GET", url, "", nil, 404)
}

// Two simultaneous viewers can fetch a preview without changing the full
// attachment. A cached preview follows the same access and deletion rules.
func TestChatPreview(t *testing.T) {
	f := setup(t)
	owner, reader := f.claim(), f.login("Viewer", false)
	owner.voice("join", obj{"channel_id": "one"})
	src := image.NewRGBA(image.Rect(0, 0, 1920, 160))
	for y := 0; y < src.Bounds().Dy(); y++ {
		for x := 0; x < 1600; x++ {
			src.SetRGBA(x, y, color.RGBA{uint8(x / 8), uint8(y), uint8(x / 16), 255})
		}
	}
	var data bytes.Buffer
	if err := png.Encode(&data, src); err != nil {
		t.Fatal(err)
	}
	url := owner.upload("one", data.Bytes())
	preview := url + "/thumb"
	f.browser().picture("GET", preview, "", nil, 401)
	reader.picture("GET", preview, "", nil, 404)
	var msg store.RoomLog
	decode(t, owner.voice("chat.send", obj{"channel_id": "one", "image_url": url}), &msg)
	t.Run("concurrent", func(t *testing.T) {
		for range 3 {
			t.Run("read", func(t *testing.T) {
				t.Parallel()
				c := *reader
				c.t = t
				b, h := c.picture("GET", preview, "", nil, 200)
				img, err := jpeg.Decode(bytes.NewReader(b))
				if err != nil || img.Bounds() != image.Rect(0, 0, 960, 80) || h.Get("Content-Type") != "image/jpeg" || !strings.Contains(h.Get("Cache-Control"), "no-store") {
					t.Fatalf("invalid preview (%d bytes): %v", len(b), err)
				}
				r, g, bv, _ := img.At(925, 40).RGBA()
				if min(r, g, bv) < 60000 {
					t.Fatal("transparent background was not flattened on white")
				}
			})
		}
	})
	if b, _ := owner.picture("GET", url, "", nil, 200); !bytes.Equal(b, data.Bytes()) {
		t.Fatal("original changed")
	}
	owner.call("channel.update", obj{"channel_id": "one", "data": obj{"password": "room code"}}, "", 200)
	reader.picture("GET", preview, "", nil, 404)
	reader.voice("join", obj{"channel_id": "one", "password": "room code"})
	reader.picture("GET", preview, "", nil, 200)
	reader.voice("leave", obj{})
	reader.picture("GET", preview, "", nil, 404)
	owner.voice("chat.delete", obj{"channel_id": "one", "id": msg.ID})
	owner.picture("GET", preview, "", nil, 404)
}

func TestPreviewFollowsHistoryLimit(t *testing.T) {
	owner := setup(t).claim()
	owner.voice("join", obj{"channel_id": "one"})
	var data bytes.Buffer
	if err := jpeg.Encode(&data, image.NewRGBA(image.Rect(0, 0, 30, 1440)), nil); err != nil {
		t.Fatal(err)
	}
	raw, _ := owner.picture("POST", "/v1/internal/voice.upload?channel_id=one", "image/jpeg", data.Bytes(), 200)
	var file struct{ URL string }
	decode(t, raw, &file)
	owner.voice("chat.send", obj{"channel_id": "one", "image_url": file.URL})
	preview := file.URL + "/thumb"
	b, _ := owner.picture("GET", preview, "", nil, 200)
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(b))
	if err != nil || cfg.Width != 20 || cfg.Height != 960 {
		t.Fatalf("portrait preview: %+v %v", cfg, err)
	}
	for range 200 {
		owner.voice("chat.send", obj{"channel_id": "one", "text": "next"})
	}
	owner.picture("GET", preview, "", nil, 404)
	owner.picture("GET", file.URL, "", nil, 404)
}
