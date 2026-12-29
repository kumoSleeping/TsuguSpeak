package store

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	_ "image/png"
	"math"
	"strings"

	"tsuguspeak/internal/fault"
)

const ServerFace = "server:face"
const facePath = "/v1/internal/face"
const channelFace = "channel:"

// ChannelFace owns the picture of a channel or a group of them.
func ChannelFace(id string) string { return channelFace + id }

type Image struct {
	Width, Height int
	MIME          string
	Body          []byte
}

type Avatar struct {
	Owner   string
	Version string
	Image
}

func NewAvatar(owner string, img Image) *Avatar {
	a := &Avatar{Owner: owner, Image: img}
	if len(img.Body) > 0 {
		digest := sha256.Sum256(img.Body)
		a.Version = hex.EncodeToString(digest[:12])
	}
	return a
}

func AvatarURL(owner, version string) string {
	if version == "" {
		return ""
	}
	if owner == ServerFace {
		return facePath + "?v=" + version
	}
	if id, ok := strings.CutPrefix(owner, channelFace); ok {
		return "/v1/internal/channels/" + id + "/avatar?v=" + version
	}
	return "/v1/internal/users/" + owner + "/avatar?v=" + version
}

type Images interface {
	Avatar(owner string) (Avatar, error)
	Upload(channelID, userID string, img Image) (string, error)
	ChatImage(channelID, id, userID string) (Image, error)
}

func saveAvatar(tx *sql.Tx, a *Avatar) error {
	if len(a.Body) == 0 {
		_, err := tx.Exec("DELETE FROM avatars WHERE owner=?", a.Owner)
		return err
	}
	_, err := tx.Exec("INSERT OR REPLACE INTO avatars(owner,version,mime,body) VALUES(?,?,?,?)", a.Owner, a.Version, a.MIME, a.Body)
	return err
}

func (s *SQLiteStore) Avatar(owner string) (Avatar, error) {
	a := Avatar{Owner: owner}
	err := s.db.QueryRow("SELECT version,mime,body FROM avatars WHERE owner=?", owner).Scan(&a.Version, &a.MIME, &a.Body)
	if errors.Is(err, sql.ErrNoRows) {
		return Avatar{}, fault.NotFound
	}
	return a, err
}

func imagePrefix(channelID string) string { return "/v1/internal/voice.images/" + channelID + "/" }

// A pending upload is only visible to its author. Once attached, its
// lifetime is bound to the log row by the foreign key.
const draftLifetime = 3600

func (s *SQLiteStore) Upload(channelID, userID string, img Image) (string, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	if _, err = tx.Exec("DELETE FROM chat_images WHERE log_id IS NULL AND created_at<=unixepoch()-?", draftLifetime); err != nil {
		return "", err
	}
	id := rand.Text()
	if _, err = tx.Exec("INSERT INTO chat_images(id,channel_id,user_id,width,height,mime,body) VALUES(?,?,?,?,?,?,?)", id, channelID, userID, img.Width, img.Height, img.MIME, img.Body); err != nil {
		return "", err
	}
	return imagePrefix(channelID) + id, tx.Commit()
}

// A derivative goes through the same hub permissions and draft ownership checks
// as the original. Upload IDs never contain a slash.
const thumbSuffix = "/thumb"

func ThumbnailKey(id string) string { return id + thumbSuffix }

func (s *SQLiteStore) ChatImage(channelID, key, userID string) (Image, error) {
	id, thumb := strings.CutSuffix(key, thumbSuffix)
	const visible = ` WHERE i.channel_id=? AND i.id=? AND (i.log_id IS NOT NULL OR
 (i.user_id=? AND i.created_at>unixepoch()-?))`
	var img Image
	var cached bool
	query := `SELECT i.mime,i.body,0 FROM chat_images i`
	if thumb {
		// Disposable disk cache. Deleting an image, including through log retention
		// or channel deletion, removes the derivative in the same transaction.
		if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS chat_thumbs(
    id TEXT PRIMARY KEY REFERENCES chat_images(id) ON DELETE CASCADE,
    body BLOB NOT NULL)`); err != nil {
			return img, err
		}
		query = `SELECT i.mime,coalesce(t.body,i.body), t.id IS NOT NULL
     FROM chat_images i LEFT JOIN chat_thumbs t ON i.id=t.id`
	}
	err := s.db.QueryRow(query+visible, channelID, id, userID, draftLifetime).Scan(&img.MIME, &img.Body, &cached)
	if errors.Is(err, sql.ErrNoRows) {
		return Image{}, fault.NotFound
	}
	if err != nil || !thumb {
		return img, err
	}
	if cached {
		img.MIME = "image/jpeg"
		return img, nil
	}
	if img.MIME != "image/png" && img.MIME != "image/jpeg" {
		return img, nil
	}
	jpegBody, err := thumbnail(img.Body)
	if err != nil || jpegBody == nil {
		return img, err
	}
	// Resizing holds no SQLite connection. The message may have been withdrawn
	// while it ran, so only cache if the source is still visible.
	res, err := s.db.Exec(`INSERT INTO chat_thumbs(id,body) SELECT i.id,? FROM chat_images i`+visible+
		` ON CONFLICT(id) DO UPDATE SET body=excluded.body`, jpegBody, channelID, id, userID, draftLifetime)
	if err != nil {
		return Image{}, err
	}
	if n, err := res.RowsAffected(); err != nil {
		return Image{}, err
	} else if n == 0 {
		return Image{}, fault.NotFound
	}
	return Image{MIME: "image/jpeg", Body: jpegBody}, nil
}

// Like Ir, skip small originals and never upscale. Use a box filter so
// shrinking a screenshot also samples its fine strokes. RGBA64At returns
// premultiplied channels; composite transparent pixels on white for JPEG.
func thumbnail(data []byte) ([]byte, error) {
	const side = 960
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width < 1 || cfg.Height < 1 || int64(cfg.Width)*int64(cfg.Height) > 40_000_000 {
		return nil, fault.ImageFormat
	}
	longest := max(cfg.Width, cfg.Height)
	if longest <= side && len(data) <= 64<<10 {
		return nil, nil
	}
	src, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, fault.ImageFormat
	}
	pixels, ok := src.(image.RGBA64Image)
	if !ok {
		return nil, nil
	}
	w, h := cfg.Width, cfg.Height
	if longest > side {
		w, h = max(1, w*side/longest), max(1, h*side/longest)
	}
	dst := downsample(pixels, w, h)
	if format == "jpeg" {
		dst = orient(dst, jpegOrientation(data))
	}
	// Busy photos can still cost hundreds of KiB at 960 px. Reduce the
	// preview further before sacrificing all the detail to JPEG artifacts.
	const budget = 96 << 10
	var out bytes.Buffer
	for {
		out.Reset()
		if err = jpeg.Encode(&out, dst, &jpeg.Options{Quality: 76}); err != nil {
			return nil, err
		}
		w, h = dst.Bounds().Dx(), dst.Bounds().Dy()
		if out.Len() <= budget || max(w, h) <= 340 {
			return out.Bytes(), nil
		}
		ratio := 0.9 * math.Sqrt(float64(budget)/float64(out.Len()))
		dst = downsample(dst, max(1, int(float64(w)*ratio)), max(1, int(float64(h)*ratio)))
	}
}

func downsample(pixels image.RGBA64Image, w, h int) *image.RGBA {
	width, height := pixels.Bounds().Dx(), pixels.Bounds().Dy()
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		y0, y1 := y*height/h, (y+1)*height/h
		for x := 0; x < w; x++ {
			x0, x1 := x*width/w, (x+1)*width/w
			var red, green, blue uint64
			for sy := y0; sy < y1; sy++ {
				for sx := x0; sx < x1; sx++ {
					c := pixels.RGBA64At(sx, sy)
					white := uint64(65535 - c.A)
					red += uint64(c.R) + white
					green += uint64(c.G) + white
					blue += uint64(c.B) + white
				}
			}
			div := uint64((x1-x0)*(y1-y0)) * 257
			dst.SetRGBA(x, y, color.RGBA{R: uint8(red / div), G: uint8(green / div), B: uint8(blue / div), A: 255})
		}
	}
	return dst
}

// orient applies an EXIF orientation (1–8).
func orient(src *image.RGBA, o int) *image.RGBA {
	if o < 2 || o > 8 {
		return src
	}
	w, h := src.Bounds().Dx(), src.Bounds().Dy()
	dw, dh := w, h
	if o >= 5 {
		dw, dh = h, w
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < dh; y++ {
		for x := 0; x < dw; x++ {
			var sx, sy int
			switch o {
			case 2:
				sx, sy = w-1-x, y
			case 3:
				sx, sy = w-1-x, h-1-y
			case 4:
				sx, sy = x, h-1-y
			case 5:
				sx, sy = y, x
			case 6: // rotate 90° clockwise
				sx, sy = y, h-1-x
			case 7:
				sx, sy = w-1-y, h-1-x
			case 8: // rotate 90° counter-clockwise
				sx, sy = w-1-y, x
			}
			dst.SetRGBA(x, y, src.RGBAAt(sx, sy))
		}
	}
	return dst
}

// jpegOrientation is a JPEG's EXIF orientation tag; 1 when there is none.
func jpegOrientation(data []byte) int {
	if len(data) < 4 || data[0] != 0xFF || data[1] != 0xD8 {
		return 1
	}
	for i := 2; i+4 <= len(data); {
		if data[i] != 0xFF || data[i+1] == 0xDA || data[i+1] == 0xD9 {
			return 1
		}
		size := int(binary.BigEndian.Uint16(data[i+2:]))
		if size < 2 || i+2+size > len(data) {
			return 1
		}
		if seg := data[i+4 : i+2+size]; data[i+1] == 0xE1 && len(seg) > 14 && string(seg[:6]) == "Exif\x00\x00" {
			t := seg[6:]
			var bo binary.ByteOrder = binary.BigEndian
			if string(t[:2]) == "II" {
				bo = binary.LittleEndian
			}
			ifd := int(bo.Uint32(t[4:]))
			if ifd < 8 || ifd+2 > len(t) {
				return 1
			}
			for k, n := 0, int(bo.Uint16(t[ifd:])); k < n; k++ {
				e := ifd + 2 + 12*k
				if e+12 > len(t) {
					return 1
				}
				if bo.Uint16(t[e:]) == 0x0112 {
					if v := int(bo.Uint16(t[e+8:])); v >= 1 && v <= 8 {
						return v
					}
					return 1
				}
			}
			return 1
		}
		i += 2 + size
	}
	return 1
}

// Check the reply and claim the upload in the message transaction. Reject
// external URLs, cross-room references and reuse of another member's upload.
func prepareChat(tx *sql.Tx, e *RoomLog) (string, error) {
	if e.Kind != "chat" {
		return "", fault.BadInput
	}
	if e.ReplyTo != 0 {
		var found bool
		err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM logs WHERE id=? AND channel_id=? AND json_extract(data,'$.kind')='chat')`, e.ReplyTo, e.ChannelID).Scan(&found)
		if err != nil {
			return "", err
		}
		if !found {
			return "", fault.BadInput
		}
	}
	if e.ImageURL == "" {
		return "", nil
	}
	id, ok := strings.CutPrefix(e.ImageURL, imagePrefix(e.ChannelID))
	if !ok || id == "" {
		return "", fault.BadInput
	}
	err := tx.QueryRow(`SELECT width,height FROM chat_images WHERE id=? AND channel_id=? AND user_id=?
   AND log_id IS NULL AND created_at>unixepoch()-?`, id, e.ChannelID, e.UserID, draftLifetime).Scan(&e.ImageWidth, &e.ImageHeight)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fault.BadInput
	}
	return id, err
}

func (s *SQLiteStore) RemoveChat(channelID string, id int64, actor string, admin bool) error {
	result, err := s.db.Exec(`DELETE FROM logs WHERE channel_id=? AND id=? AND json_extract(data,'$.kind')='chat'
 AND (? OR json_extract(data,'$.user_id')=?)`, channelID, id, admin, actor)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n != 1 {
		return fault.Forbidden
	}
	return nil
}
