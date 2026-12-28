package store

import (
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"errors"
	"time"

	"tsuguspeak/internal/fault"
)

const (
	Pending  = "pending"
	Approved = "approved"
	Rejected = "rejected"
	Expired  = "expired"
)

type Application struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	IP      string `json:"ip"`
	Device  string `json:"device"`
	Status  string `json:"status"`
	Created int64  `json:"created_at"`
	Expires int64  `json:"expires_at"`
}

type Queue struct {
	Open     bool          `json:"open"`
	Requests []Application `json:"requests"`
}

type scanner interface{ Scan(...any) error }

const applicationColumns = "id,name,ip,device,status,created_at,expires_at"

func readApplication(row scanner) (Application, error) {
	var a Application
	err := row.Scan(&a.ID, &a.Name, &a.IP, &a.Device, &a.Status, &a.Created, &a.Expires)
	return a, err
}

func (s *SQLiteStore) Request(name, ip, device string, verifier []byte) (Application, bool, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return Application{}, false, err
	}
	defer tx.Rollback()
	now := time.Now()
	if _, err = tx.Exec("DELETE FROM applications WHERE expires_at<=?", now.UnixMilli()); err != nil {
		return Application{}, false, err
	}
	existing, err := readApplication(tx.QueryRow("SELECT "+applicationColumns+" FROM applications WHERE verifier=?", verifier))
	if err == nil {
		if existing.Status != Pending && existing.Status != Approved {
			return Application{}, false, fault.ApplicationExpired
		}
		return existing, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return Application{}, false, err
	}
	var open bool
	var attempts, pending int
	err = tx.QueryRow(`SELECT open, (SELECT count(*) FROM applications WHERE ip=? AND created_at>?),
 (SELECT count(*) FROM applications WHERE status='pending') FROM login_config`, ip, now.Add(-10*time.Minute).UnixMilli()).Scan(&open, &attempts, &pending)
	if err != nil {
		return Application{}, false, err
	}
	if !open {
		return Application{}, false, fault.ApplicationsClosed
	}
	if attempts >= 3 {
		return Application{}, false, fault.TooManyAttempts
	}
	if pending >= 50 {
		return Application{}, false, fault.QueueFull
	}
	a := Application{ID: "a_" + rand.Text(), Name: name, IP: ip, Device: device, Status: Pending, Created: now.UnixMilli(), Expires: now.Add(30 * time.Minute).UnixMilli()}
	_, err = tx.Exec("INSERT INTO applications("+applicationColumns+",verifier) VALUES(?,?,?,?,?,?,?,?)", a.ID, a.Name, a.IP, a.Device, a.Status, a.Created, a.Expires, verifier)
	if err != nil {
		return Application{}, false, err
	}
	return a, true, tx.Commit()
}

func (s *SQLiteStore) Requests() (Queue, error) {
	q := Queue{Requests: []Application{}}
	if err := s.db.QueryRow("SELECT open FROM login_config").Scan(&q.Open); err != nil {
		return q, err
	}
	rows, err := s.db.Query("SELECT "+applicationColumns+" FROM applications WHERE status='pending' AND expires_at>? ORDER BY created_at,id", time.Now().UnixMilli())
	if err != nil {
		return q, err
	}
	defer rows.Close()
	for rows.Next() {
		a, err := readApplication(rows)
		if err != nil {
			return q, err
		}
		q.Requests = append(q.Requests, a)
	}
	return q, rows.Err()
}

func (s *SQLiteStore) Gate(open bool) error {
	_, err := s.db.Exec("UPDATE login_config SET open=?", open)
	return err
}

func (s *SQLiteStore) Decide(id string, allow bool, target string, by User) (Application, error) {
	if !by.Admin {
		return Application{}, fault.Forbidden
	}
	return s.decide(id, allow, target, by.ID, false)
}

func (s *SQLiteStore) ApproveLocal(idOrName string) (Application, error) {
	return s.decide(idOrName, true, "", "", true)
}

func (s *SQLiteStore) decide(id string, allow bool, target, actor string, local bool) (Application, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return Application{}, err
	}
	defer tx.Rollback()
	now := time.Now().UnixMilli()
	a, err := readApplication(tx.QueryRow("SELECT "+applicationColumns+" FROM applications WHERE id=? AND status='pending' AND expires_at>?", id, now))
	if local && errors.Is(err, sql.ErrNoRows) {
		var n int
		if err = tx.QueryRow("SELECT count(*) FROM applications WHERE name=? AND status='pending' AND expires_at>?", id, now).Scan(&n); err != nil {
			return a, err
		}
		if n > 1 {
			return a, fault.AmbiguousName
		}
		a, err = readApplication(tx.QueryRow("SELECT "+applicationColumns+" FROM applications WHERE name=? AND status='pending' AND expires_at>?", id, now))
	}
	if errors.Is(err, sql.ErrNoRows) {
		return a, fault.ApplicationExpired
	}
	if err != nil {
		return a, err
	}
	a.Status = Rejected
	if allow {
		a.Status = Approved
		if target == "" {
			target, err = createUser(tx, a.Name, Member)
			if err != nil {
				return a, err
			}
		} else {
			u, err := profile(tx, target)
			if err != nil {
				return a, err
			}
			if u.Admin && actor != u.ID {
				approver, err := profile(tx, actor)
				if err != nil || !approver.Master {
					return a, fault.Forbidden
				}
			}
		}
		if local {
			if _, err = tx.Exec("UPDATE login_config SET master_id=? WHERE master_id IS NULL", target); err != nil {
				return a, err
			}
		}
	} else {
		target = ""
	}
	r, err := tx.Exec("UPDATE applications SET status=?,user_id=nullif(?,'') WHERE id=? AND status='pending'", a.Status, target, a.ID)
	if err != nil {
		return a, err
	}
	if n, _ := r.RowsAffected(); n != 1 {
		return a, fault.ApplicationExpired
	}
	return a, tx.Commit()
}

func (s *SQLiteStore) Poll(id string, proof []byte, session Session) (string, User, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return "", User{}, err
	}
	defer tx.Rollback()
	var verifier []byte
	var status, target string
	err = tx.QueryRow("SELECT verifier,status,coalesce(user_id,'') FROM applications WHERE id=? AND expires_at>?", id, time.Now().UnixMilli()).Scan(&verifier, &status, &target)
	if errors.Is(err, sql.ErrNoRows) {
		return Expired, User{}, nil
	}
	if err != nil {
		return "", User{}, err
	}
	if subtle.ConstantTimeCompare(verifier, proof) != 1 {
		return "", User{}, fault.Forbidden
	}
	if status == "claimed" {
		return Expired, User{}, nil
	}
	if status != Approved {
		return status, User{}, nil
	}
	r, err := tx.Exec("UPDATE applications SET status='claimed' WHERE id=? AND status='approved'", id)
	if err != nil {
		return "", User{}, err
	}
	if n, _ := r.RowsAffected(); n != 1 {
		return Expired, User{}, nil
	}
	u, err := issue(tx, target, session)
	if err != nil {
		return "", User{}, err
	}
	return Approved, u, tx.Commit()
}
