package store

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"tsuguspeak/internal/fault"
	_ "modernc.org/sqlite"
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
	if _, err := s.db.Exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;`); err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var version int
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
	case 1:
	default:
		return fmt.Errorf("unsupported database version %d", version)
	}
	return tx.Commit()
}

func (s *SQLiteStore) Load() ([]Channel, Settings, error) {
	var cfg Settings
	var data []byte
	if err := s.db.QueryRow("SELECT data FROM settings WHERE id=1").Scan(&data); err != nil {
		return nil, cfg, err
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, cfg, err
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
	rows, err := s.db.Query("SELECT id,data FROM logs WHERE channel_id=? ORDER BY id", channelID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	logs := []RoomLog{}
	for rows.Next() {
		var e RoomLog
		var id int64
		var data []byte
		if err = rows.Scan(&id, &data); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(data, &e); err != nil {
			return nil, err
		}
		e.ID = id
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
	for i, e := range c.Logs {
		b, err := json.Marshal(e)
		if err != nil {
			return err
		}
		result, err := tx.Exec("INSERT INTO logs(channel_id,data) VALUES(?,?)", e.ChannelID, string(b))
		if err != nil {
			return err
		}
		c.Logs[i].ID, err = result.LastInsertId()
		if err != nil {
			return err
		}
		_, err = tx.Exec(`DELETE FROM logs WHERE channel_id=? AND id<=(
   SELECT id FROM logs WHERE channel_id=? ORDER BY id DESC LIMIT 1 OFFSET 200)`, e.ChannelID, e.ChannelID)
		if err != nil {
			return err
		}
	}
	if c.DeleteID != "" {
		_, err := tx.Exec("DELETE FROM channels WHERE id=?", c.DeleteID)
		return err
	}
	return nil
}

type rowReader interface{ QueryRow(string, ...any) *sql.Row }

func lookup(db rowReader, key string) (User, error) {
	var u User
	err := db.QueryRow(`SELECT id,name,role,gagged FROM users JOIN sessions ON user_id=id
 WHERE token_hash=? AND expires>unixepoch()`, key).Scan(&u.ID, &u.Name, &u.Role, &u.Gagged)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, fault.Unauthorized
	}
	u.Seed = u.ID
	u.Admin = u.Role == Admin
	u.All = true
	return u, err
}

func (s *SQLiteStore) Lookup(key string) (User, error) { return lookup(s.db, key) }
func (s *SQLiteStore) SaveSession(key, name string, admin bool, expires time.Time) (User, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return User{}, err
	}
	defer tx.Rollback()
	if _, err = tx.Exec("DELETE FROM sessions WHERE expires<=unixepoch()"); err != nil {
		return User{}, err
	}
	u, err := lookup(tx, key)
	if errors.Is(err, fault.Unauthorized) {
		u.ID = "u_" + rand.Text()
		u.Seed = u.ID
		u.Role = Member
	} else if err != nil {
		return User{}, err
	}
	u.Name = name
	if admin {
		u.Role = Admin
	}
	if _, err = tx.Exec(`INSERT INTO users(id,name,role) VALUES(?,?,?) ON CONFLICT(id)
 DO UPDATE SET name=excluded.name,role=excluded.role`, u.ID, u.Name, u.Role); err != nil {
		return User{}, err
	}
	if _, err = tx.Exec("INSERT OR REPLACE INTO sessions VALUES(?,?,?)", key, u.ID, expires.Unix()); err != nil {
		return User{}, err
	}
	u.Admin = u.Role == Admin
	u.All = true
	return u, tx.Commit()
}

func (s *SQLiteStore) Revoke(key string) error {
	_, err := s.db.Exec("DELETE FROM sessions WHERE token_hash=?", key)
	return err
}

func (s *SQLiteStore) Remembered(p Pass) (bool, error) {
	var ok bool
	err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM passes WHERE channel_id=? AND user_id=? AND pass_ver=?)", p.ChannelID, p.UserID, p.Version).Scan(&ok)
	return ok, err
}
