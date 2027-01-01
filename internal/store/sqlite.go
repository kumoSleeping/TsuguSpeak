package store

import (
	"database/sql"
	"encoding/json"
	"fmt"

	_ "modernc.org/sqlite"
	"tsuguspeak/internal/timeline"
)

type SQLiteStore struct{ db *sql.DB }

func Open(path string) (*SQLiteStore, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &SQLiteStore{db}
	if err = s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *SQLiteStore) Close() error { return s.db.Close() }

func (s *SQLiteStore) migrate() error {
	if _, err := s.db.Exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;`); err != nil {
		return err
	}
	var version int
	if err := s.db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version == 0 {
		if _, err := s.db.Exec(`PRAGMA auto_vacuum=INCREMENTAL;`); err != nil {
			return err
		}
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = tx.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	switch version {
	case 0:
		if _, err = tx.Exec(`
   CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,gagged INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
   CREATE TABLE settings (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
   CREATE TABLE channels (id TEXT PRIMARY KEY, data TEXT NOT NULL, password_hash TEXT NOT NULL,pass_ver INTEGER NOT NULL);
   CREATE TABLE passes (channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id), pass_ver INTEGER NOT NULL, PRIMARY KEY(channel_id,user_id));
   CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE, data TEXT NOT NULL);
   CREATE INDEX logs_by_channel ON logs(channel_id,id);
   PRAGMA user_version=1;
  `); err != nil {
			return err
		}
		if err = apply(tx, seed()); err != nil {
			return err
		}
		fallthrough
	case 1:
		// Legacy nickname logins have no device ID and must go through approval.
		if _, err = tx.Exec(`
   ALTER TABLE users ADD COLUMN approved INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE sessions ADD COLUMN session_id TEXT;
   ALTER TABLE sessions ADD COLUMN device TEXT NOT NULL DEFAULT '';
   ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE sessions ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0;
   CREATE UNIQUE INDEX device_session ON sessions(session_id);
   CREATE INDEX sessions_by_member ON sessions(user_id);
   CREATE TABLE login_config(id INTEGER PRIMARY KEY, open INTEGER NOT NULL, master_id TEXT REFERENCES users(id));
   INSERT INTO login_config VALUES(1,0,NULL);
   CREATE TABLE applications(id TEXT PRIMARY KEY, name TEXT NOT NULL, verifier BLOB NOT NULL UNIQUE,
     ip TEXT NOT NULL, device TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL, user_id TEXT REFERENCES users(id));
   CREATE INDEX applications_by_ip ON applications(ip,created_at);
   CREATE INDEX applications_by_expiry ON applications(expires_at);
   UPDATE settings SET data=json_set(data,'$.bitrate_cap_kbps',48) WHERE json_extract(data,'$.bitrate_cap_kbps')=32;
   UPDATE channels SET data=json_set(data,'$.bitrate_kbps',48) WHERE
    (id IN ('hall','quiet','afk') AND json_extract(data,'$.bitrate_kbps')=32)
    OR (id IN ('one','two','dev') AND json_extract(data,'$.bitrate_kbps')=40);
   PRAGMA user_version=2;
  `); err != nil {
			return err
		}
		fallthrough
	case 2:
		// The old admission switch did not express consent to live prompts.
		if _, err = tx.Exec(`UPDATE login_config SET open=0 WHERE open!=0; PRAGMA user_version=3;`); err != nil {
			return err
		}
		fallthrough
	case 3:
		if _, err = tx.Exec(`
   CREATE TABLE avatars(owner TEXT PRIMARY KEY,version TEXT NOT NULL,mime TEXT NOT NULL,body BLOB NOT NULL);
   CREATE TABLE chat_images(id TEXT PRIMARY KEY,channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id),log_id INTEGER UNIQUE REFERENCES logs(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL DEFAULT(unixepoch()),width INTEGER NOT NULL,height INTEGER NOT NULL,mime TEXT NOT NULL,body BLOB NOT NULL);
   CREATE INDEX chat_images_room ON chat_images(channel_id);
   CREATE INDEX chat_images_pending ON chat_images(created_at) WHERE log_id IS NULL;
   PRAGMA user_version=4;
  `); err != nil {
			return err
		}
	case 4:
	default:
		return fmt.Errorf("unsupported database version %d", version)
	}
	if _, err = tx.Exec(timelineSchema + loginSchema); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *SQLiteStore) Load() ([]Channel, Settings, error) {
	cfg := Settings{TimelineRetentionHours: timeline.DefaultHours}
	var data []byte
	if err := s.db.QueryRow("SELECT data FROM settings WHERE id=1").Scan(&data); err != nil {
		return nil, cfg, err
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, cfg, err
	}
	if cfg.ServerName == "" {
		cfg.ServerName = DefaultServerName
	}
	rows, err := s.db.Query("SELECT data,password_hash,pass_ver FROM channels ORDER BY rowid")
	if err != nil {
		return nil, cfg, err
	}
	defer rows.Close()
	cs := []Channel{}
	for rows.Next() {
		var c Channel
		if err = rows.Scan(&data, &c.PasswordHash, &c.PassVersion); err != nil {
			return nil, cfg, err
		}
		if err = json.Unmarshal(data, &c); err != nil {
			return nil, cfg, err
		}
		c.Locked = c.PasswordHash != ""
		cs = append(cs, c)
	}
	return cs, cfg, rows.Err()
}

func (s *SQLiteStore) Logs(channelID string) ([]RoomLog, error) {
	rows, err := s.db.Query(`SELECT l.id,l.data,coalesce(a.version,'') FROM logs l LEFT JOIN avatars a ON a.owner=json_extract(l.data,'$.user_id') WHERE l.channel_id=? ORDER BY l.id`, channelID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	logs := []RoomLog{}
	for rows.Next() {
		var e RoomLog
		var id int64
		var data []byte
		var avatarVersion string
		if err = rows.Scan(&id, &data, &avatarVersion); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(data, &e); err != nil {
			return nil, err
		}
		e.ID = id
		e.UserAvatar = AvatarURL(e.UserID, avatarVersion)
		logs = append(logs, e)
	}
	return logs, rows.Err()
}

func (s *SQLiteStore) Apply(c Change) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = apply(tx, c); err != nil {
		return err
	}
	return tx.Commit()
}

func apply(tx *sql.Tx, c Change) error {
	if c.ClearTimeline != nil {
		if err := clearTimeline(tx, *c.ClearTimeline); err != nil {
			return err
		}
	}
	if c.TrimTimelineBefore != 0 {
		if err := trimTimeline(tx, c.TrimTimelineBefore); err != nil {
			return err
		}
	}
	if c.Avatar != nil {
		if err := saveAvatar(tx, c.Avatar); err != nil {
			return err
		}
	}
	if p := c.Pass; p != nil {
		if _, err := tx.Exec("INSERT OR REPLACE INTO passes VALUES(?,?,?)", p.ChannelID, p.UserID, p.Version); err != nil {
			return err
		}
	}
	if u := c.Gag; u != nil {
		if _, err := tx.Exec("UPDATE users SET gagged=? WHERE id=?", u.Gagged, u.ID); err != nil {
			return err
		}
	}
	if c.Settings != nil {
		b, err := json.Marshal(c.Settings)
		if err != nil {
			return err
		}
		if _, err = tx.Exec("INSERT OR REPLACE INTO settings VALUES(1,?)", string(b)); err != nil {
			return err
		}
	}
	for _, ch := range c.Channels {
		b, err := json.Marshal(ch)
		if err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO channels VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
  data=excluded.data,password_hash=excluded.password_hash,pass_ver=excluded.pass_ver`, ch.ID, string(b), ch.PasswordHash, ch.PassVersion)
		if err != nil {
			return err
		}
	}
	for i := range c.Logs {
		e := &c.Logs[i]
		var imageID string
		if e.ImageURL != "" || e.ReplyTo != 0 {
			var err error
			imageID, err = prepareChat(tx, e)
			if err != nil {
				return err
			}
		}
		b, err := json.Marshal(e)
		if err != nil {
			return err
		}
		result, err := tx.Exec("INSERT INTO logs(channel_id,data) VALUES(?,?)", e.ChannelID, string(b))
		if err != nil {
			return err
		}
		e.ID, err = result.LastInsertId()
		if err != nil {
			return err
		}
		if imageID != "" {
			if _, err = tx.Exec("UPDATE chat_images SET log_id=? WHERE id=?", e.ID, imageID); err != nil {
				return err
			}
		}
		_, err = tx.Exec(`DELETE FROM logs WHERE channel_id=? AND id<=(
   SELECT id FROM logs WHERE channel_id=? ORDER BY id DESC LIMIT 1 OFFSET 200)`, e.ChannelID, e.ChannelID)
		if err != nil {
			return err
		}
	}
	if c.DeleteID != "" {
		if _, err := tx.Exec("DELETE FROM avatars WHERE owner=?", ChannelFace(c.DeleteID)); err != nil {
			return err
		}
		_, err := tx.Exec("DELETE FROM channels WHERE id=?", c.DeleteID)
		return err
	}
	return nil
}

func (s *SQLiteStore) Remembered(p Pass) (bool, error) {
	var ok bool
	err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM passes WHERE channel_id=? AND user_id=? AND pass_ver=?)", p.ChannelID, p.UserID, p.Version).Scan(&ok)
	return ok, err
}
