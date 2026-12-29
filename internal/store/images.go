package store

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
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

func (s *SQLiteStore) ChatImage(channelID, id, userID string) (Image, error) {
	var img Image
	err := s.db.QueryRow(`SELECT mime,body FROM chat_images WHERE channel_id=? AND id=?
 AND (log_id IS NOT NULL OR (user_id=? AND created_at>unixepoch()-?))`, channelID, id, userID, draftLifetime).Scan(&img.MIME, &img.Body)
	if errors.Is(err, sql.ErrNoRows) {
		return Image{}, fault.NotFound
	}
	return img, err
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
