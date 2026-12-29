package store

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"time"

	"tsuguspeak/internal/fault"
)

type Device struct {
	ID       string `json:"id"`
	Name     string `json:"device"`
	Created  int64  `json:"created_at"`
	LastSeen int64  `json:"last_seen"`
	Current  bool   `json:"current"`
}

type MemberInfo struct {
	User
	Sessions []Device `json:"sessions"`
}

type Session struct {
	ID, Hash, Device string
	Created, Expires int64
}

type Sessions interface {
	Lookup(hash string) (User, error)
	Login(name string, master bool, session Session) (User, error)
	Rename(userID, name string) (User, error)
	MasterID() (string, error)
	Request(name, ip, device string, verifier []byte) (Application, bool, error)
	Poll(id string, proof []byte, session Session) (string, User, error)
	Requests() (Queue, error)
	Decide(id string, allow bool, target string, by User) (Application, error)
	Gate(open bool) error
	Members(current string) ([]MemberInfo, error)
	SetRole(actor, target string, admin bool) (User, error)
	Revoke(actor User, target, sessionID string) error
	Logout(sessionID string) error
	IssueLink(Link) error
	PeekLink(hash string) (User, error)
	RedeemLink(hash, name string, session Session) (User, error)
	SetPassword(userID, hash string) error
	HasPassword(userID string) (bool, error)
	Password(name string) (userID, hash string, err error)
	Enter(userID string, session Session) (User, error)
}

type queryer interface{ QueryRow(string, ...any) *sql.Row }

func (u *User) profile() {
	u.Seed = u.ID
	if u.Avatar != "" {
		u.Avatar = AvatarURL(u.ID, u.Avatar)
	}
	u.All = true
	u.Admin = u.Master || u.Role == Admin
	if u.Admin {
		u.Role = Admin
	}
}

const profileColumns = "u.id,u.name,u.role,u.gagged,coalesce(u.id=c.master_id,0),coalesce((SELECT version FROM avatars WHERE owner=u.id),'')"

func profile(q queryer, id string) (User, error) {
	var u User
	err := q.QueryRow("SELECT "+profileColumns+" FROM users u CROSS JOIN login_config c WHERE u.id=? AND u.approved", id).Scan(&u.ID, &u.Name, &u.Role, &u.Gagged, &u.Master, &u.Avatar)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, fault.NotFound
	}
	u.profile()
	return u, err
}

func (s *SQLiteStore) MasterID() (string, error) {
	var id string
	err := s.db.QueryRow("SELECT coalesce(master_id,'') FROM login_config").Scan(&id)
	return id, err
}

func (s *SQLiteStore) Lookup(hash string) (User, error) {
	var u User
	var seen int64
	now := time.Now()
	err := s.db.QueryRow("SELECT "+profileColumns+`,s.session_id,s.last_seen FROM sessions s JOIN users u ON s.user_id=u.id CROSS JOIN login_config c
 WHERE s.token_hash=? AND s.session_id IS NOT NULL AND u.approved AND s.expires>?`, hash, now.Unix()).Scan(&u.ID, &u.Name, &u.Role, &u.Gagged, &u.Master, &u.Avatar, &u.SessionID, &seen)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, fault.Unauthorized
	}
	if err != nil {
		return User{}, err
	}
	u.profile()
	if now.UnixMilli()-seen >= 60000 {
		_, err = s.db.Exec("UPDATE sessions SET last_seen=? WHERE session_id=?", now.UnixMilli(), u.SessionID)
	}
	return u, err
}

func (s *SQLiteStore) ActiveSession(userID, sessionID string) (bool, error) {
	var ok bool
	err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM sessions WHERE user_id=? AND session_id=? AND expires>?)", userID, sessionID, time.Now().Unix()).Scan(&ok)
	return ok, err
}

func createUser(tx *sql.Tx, name, role string) (string, error) {
	id := "u_" + rand.Text()
	_, err := tx.Exec("INSERT INTO users(id,name,role,approved) VALUES(?,?,?,1)", id, name, role)
	return id, err
}

func issue(tx *sql.Tx, id string, d Session) (User, error) {
	u, err := profile(tx, id)
	if err != nil {
		return User{}, err
	}
	if _, err = tx.Exec("DELETE FROM sessions WHERE expires<=? OR session_id IS NULL", d.Created/1000); err != nil {
		return User{}, err
	}
	_, err = tx.Exec(`INSERT INTO sessions(token_hash,user_id,expires,session_id,device,created_at,last_seen) VALUES(?,?,?,?,?,?,?)`,
		d.Hash, id, d.Expires, d.ID, d.Device, d.Created, d.Created)
	u.SessionID = d.ID
	return u, err
}

// Login is reserved for a verified bootstrap claim or the configured automation token.
func (s *SQLiteStore) Login(name string, master bool, session Session) (User, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return User{}, err
	}
	defer tx.Rollback()
	id, err := createUser(tx, name, Admin)
	if err != nil {
		return User{}, err
	}
	if master {
		r, err := tx.Exec("UPDATE login_config SET master_id=? WHERE master_id IS NULL", id)
		if err != nil {
			return User{}, err
		}
		if n, _ := r.RowsAffected(); n != 1 {
			return User{}, fault.AlreadyClaimed
		}
	}
	u, err := issue(tx, id, session)
	if err != nil {
		return User{}, err
	}
	return u, tx.Commit()
}

func (s *SQLiteStore) Rename(id, name string) (User, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return User{}, err
	}
	defer tx.Rollback()
	var has bool
	if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM passwords WHERE user_id=?)", id).Scan(&has); err != nil {
		return User{}, err
	}
	if has {
		if taken, err := nameTaken(tx, id, name); err != nil {
			return User{}, err
		} else if taken {
			return User{}, fault.NameTaken
		}
	}
	if _, err = tx.Exec("UPDATE users SET name=? WHERE id=? AND approved", name, id); err != nil {
		return User{}, err
	}
	u, err := profile(tx, id)
	if err != nil {
		return User{}, err
	}
	return u, tx.Commit()
}

func (s *SQLiteStore) Members(current string) ([]MemberInfo, error) {
	rows, err := s.db.Query("SELECT "+profileColumns+`,coalesce(s.session_id,''),coalesce(s.device,''),coalesce(s.created_at,0),coalesce(s.last_seen,0)
 FROM users u CROSS JOIN login_config c LEFT JOIN sessions s ON u.id=s.user_id AND s.session_id IS NOT NULL AND s.expires>?
 WHERE u.approved ORDER BY u.id=c.master_id DESC,u.role,u.id,s.last_seen DESC`, time.Now().Unix())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []MemberInfo{}
	for rows.Next() {
		var u User
		var d Device
		if err = rows.Scan(&u.ID, &u.Name, &u.Role, &u.Gagged, &u.Master, &u.Avatar, &d.ID, &d.Name, &d.Created, &d.LastSeen); err != nil {
			return nil, err
		}
		if len(list) == 0 || list[len(list)-1].ID != u.ID {
			u.profile()
			list = append(list, MemberInfo{u, []Device{}})
		}
		if d.ID != "" {
			d.Current = d.ID == current
			m := &list[len(list)-1]
			m.Sessions = append(m.Sessions, d)
		}
	}
	return list, rows.Err()
}

func (s *SQLiteStore) SetRole(actor, target string, admin bool) (User, error) {
	role := Member
	if admin {
		role = Admin
	}
	r, err := s.db.Exec(`UPDATE users SET role=? WHERE id=? AND approved AND id!=? AND (SELECT master_id FROM login_config)=?`, role, target, actor, actor)
	if err != nil {
		return User{}, err
	}
	if n, _ := r.RowsAffected(); n != 1 {
		return User{}, fault.Forbidden
	}
	return profile(s.db, target)
}

// Only the local CLI can change the single Master.
func (s *SQLiteStore) SetMaster(id string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = profile(tx, id); err != nil {
		return err
	}
	if _, err = tx.Exec("UPDATE users SET role=? WHERE id=(SELECT master_id FROM login_config)", Member); err != nil {
		return err
	}
	if _, err = tx.Exec("UPDATE users SET role=?,gagged=0 WHERE id=?", Admin, id); err != nil {
		return err
	}
	if _, err = tx.Exec("UPDATE login_config SET master_id=?", id); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *SQLiteStore) Logout(id string) error {
	_, err := s.db.Exec("DELETE FROM sessions WHERE session_id=?", id)
	return err
}

func (s *SQLiteStore) Revoke(actor User, target, id string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	u, err := profile(tx, target)
	if err != nil {
		return err
	}
	if actor.ID == target {
		if id == "" || actor.SessionID == id {
			return fault.Forbidden
		}
	} else if !actor.Admin || u.Master {
		return fault.Forbidden
	}
	result, err := tx.Exec("DELETE FROM sessions WHERE user_id=? AND (?='' OR session_id=?)", target, id, id)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); id != "" && n != 1 {
		return fault.NotFound
	}
	// Nor may a link the removed device had issued let it back in.
	if _, err = tx.Exec("DELETE FROM login_links WHERE issuer_session=?", id); err != nil {
		return err
	}
	// A previously approved but uncollected device must not undo a full revocation.
	if id == "" {
		if _, err = tx.Exec("DELETE FROM login_links WHERE user_id=? OR issued_by=?", target, target); err != nil {
			return err
		}
		if _, err = tx.Exec("DELETE FROM passwords WHERE user_id=?", target); err != nil {
			return err
		}
		if _, err = tx.Exec("UPDATE applications SET status='rejected' WHERE status='approved' AND user_id=?", target); err != nil {
			return err
		}
	}
	return tx.Commit()
}
