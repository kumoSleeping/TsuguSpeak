package store

import (
	"database/sql"
	"errors"
	"time"

	"tsuguspeak/internal/fault"
)

// Additive tables, created on every start like the timeline's: no version bump,
// so an older binary can still open the database.
const loginSchema = `
CREATE TABLE IF NOT EXISTS passwords(user_id TEXT PRIMARY KEY REFERENCES users(id), hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS login_links(token_hash TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id),
 issued_by TEXT NOT NULL REFERENCES users(id), issuer_session TEXT NOT NULL, expires_at INTEGER NOT NULL);
`

// Link is a one-time login. An empty UserID invites a new member.
type Link struct {
	Hash, UserID, IssuedBy, IssuerSession string
	Expires                               int64
}

// IssueLink replaces the issuer's earlier link for the same member; invitations add up.
func (s *SQLiteStore) IssueLink(l Link) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if l.UserID != "" {
		if _, err = profile(tx, l.UserID); err != nil {
			return err
		}
	}
	if _, err = tx.Exec("DELETE FROM login_links WHERE expires_at<=? OR (user_id=? AND issued_by=?)", time.Now().Unix(), l.UserID, l.IssuedBy); err != nil {
		return err
	}
	if _, err = tx.Exec("INSERT INTO login_links VALUES(?,nullif(?,''),?,?,?)", l.Hash, l.UserID, l.IssuedBy, l.IssuerSession, l.Expires); err != nil {
		return err
	}
	return tx.Commit()
}

func linkTarget(q queryer, hash string) (string, error) {
	var id string
	err := q.QueryRow("SELECT coalesce(user_id,'') FROM login_links WHERE token_hash=? AND expires_at>?", hash, time.Now().Unix()).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fault.LinkExpired
	}
	return id, err
}

// PeekLink says whom a link signs in without using it up; a zero User is an invitation.
func (s *SQLiteStore) PeekLink(hash string) (User, error) {
	id, err := linkTarget(s.db, hash)
	if err != nil || id == "" {
		return User{}, err
	}
	return profile(s.db, id)
}

// RedeemLink uses the link up and starts a session. name is read for invitations only.
func (s *SQLiteStore) RedeemLink(hash, name string, session Session) (User, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return User{}, err
	}
	defer tx.Rollback()
	id, err := linkTarget(tx, hash)
	if err != nil {
		return User{}, err
	}
	if id == "" {
		if name == "" {
			return User{}, fault.BadInput
		}
		if id, err = createUser(tx, name, Member); err != nil {
			return User{}, err
		}
	}
	if _, err = tx.Exec("DELETE FROM login_links WHERE token_hash=?", hash); err != nil {
		return User{}, err
	}
	u, err := issue(tx, id, session)
	if err != nil {
		return User{}, err
	}
	return u, tx.Commit()
}

// A name signs in with a password, so it belongs to one password holder only.
func nameTaken(q queryer, id, name string) (bool, error) {
	var taken bool
	err := q.QueryRow("SELECT EXISTS(SELECT 1 FROM users u JOIN passwords p ON p.user_id=u.id WHERE u.name=? AND u.id!=?)", name, id).Scan(&taken)
	return taken, err
}

// SetPassword stores an already derived hash; an empty one removes the password.
func (s *SQLiteStore) SetPassword(id, hash string) error {
	if hash == "" {
		_, err := s.db.Exec("DELETE FROM passwords WHERE user_id=?", id)
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	u, err := profile(tx, id)
	if err != nil {
		return err
	}
	if taken, err := nameTaken(tx, id, u.Name); err != nil {
		return err
	} else if taken {
		return fault.NameTaken
	}
	if _, err = tx.Exec("INSERT OR REPLACE INTO passwords VALUES(?,?)", id, hash); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *SQLiteStore) HasPassword(id string) (bool, error) {
	var ok bool
	err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM passwords WHERE user_id=?)", id).Scan(&ok)
	return ok, err
}

// Password finds who signs in by this name; both results are empty when nobody does.
func (s *SQLiteStore) Password(name string) (id, hash string, err error) {
	err = s.db.QueryRow("SELECT u.id,p.hash FROM users u JOIN passwords p ON p.user_id=u.id WHERE u.name=? AND u.approved", name).Scan(&id, &hash)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", nil
	}
	return id, hash, err
}

// Enter starts a session for a member whose password was just verified.
func (s *SQLiteStore) Enter(id string, session Session) (User, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return User{}, err
	}
	defer tx.Rollback()
	u, err := issue(tx, id, session)
	if err != nil {
		return User{}, err
	}
	return u, tx.Commit()
}
