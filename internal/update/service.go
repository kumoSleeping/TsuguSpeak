package update

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"tsuguspeak/internal/atomicfile"
	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/version"
)

type State struct {
	Current       string `json:"current"`
	BuildID       string `json:"build_id"`
	Latest        string `json:"latest"`
	Notes         string `json:"notes"`
	Available     bool   `json:"available"`
	Source        bool   `json:"source"`
	Beta          bool   `json:"beta"`
	Size          int64  `json:"size"`
	Got           int64  `json:"got"`
	CheckedAt     int64  `json:"checkedAt"`
	Phase         string `json:"phase"`
	Error         string `json:"error"`
	EnginePending bool   `json:"engine_restart_pending"`
}

type Service interface {
	State() State
	Check(context.Context, *bool) (State, error)
	Apply(context.Context, bool) (State, error)
	RestartMedia(context.Context) (State, error)
}

type Options struct {
	Source, Exe, BetaPath string
	Beta                  bool
	Client                *http.Client
	GitHubAPI             string
	Restart               func() error
	RestartEngine         func(context.Context) error
	Publish               func(State)
}

type Updater struct {
	o         Options
	operation sync.Mutex
	mu        sync.Mutex
	state     State
}

func New(o Options) (*Updater, error) {
	if o.Client == nil {
		o.Client = &http.Client{Timeout: 10 * time.Minute}
	}
	if o.GitHubAPI == "" {
		o.GitHubAPI = "https://api.github.com"
	}
	if o.BetaPath != "" {
		raw, err := os.ReadFile(o.BetaPath)
		if err == nil {
			o.Beta, err = strconv.ParseBool(strings.TrimSpace(string(raw)))
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	return &Updater{o: o, state: State{Current: version.Version, BuildID: version.BuildID, Phase: "idle", Source: o.Source != "", Beta: o.Beta}}, nil
}

func (u *Updater) State() State {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.state
}

func (u *Updater) set(change func(*State)) State {
	u.mu.Lock()
	change(&u.state)
	st := u.state
	u.mu.Unlock()
	if u.o.Publish != nil {
		u.o.Publish(st)
	}
	return st
}

func (u *Updater) EngineChanged(pending bool) {
	u.set(func(s *State) { s.EnginePending = pending })
}

func (u *Updater) RestartMedia(ctx context.Context) (State, error) {
	if !u.operation.TryLock() {
		return u.State(), fault.UpdateBusy
	}
	defer u.operation.Unlock()
	if !u.State().EnginePending || u.o.RestartEngine == nil {
		return u.State(), fault.NoEngineRestart
	}
	if err := u.o.RestartEngine(ctx); err != nil {
		return u.State(), err
	}
	return u.State(), nil
}

func (u *Updater) failed(err error) (State, error) {
	return u.set(func(s *State) { s.Phase = "failed"; s.Error = err.Error() }), errors.Join(fault.UpdateFailed, err)
}

func (u *Updater) Check(ctx context.Context, beta *bool) (State, error) {
	if !u.operation.TryLock() {
		return u.State(), fault.UpdateBusy
	}
	defer u.operation.Unlock()
	if u.State().Phase == "restarting" {
		return u.State(), fault.UpdateBusy
	}
	if beta != nil {
		if u.o.BetaPath != "" {
			if err := atomicfile.JSON(u.o.BetaPath, *beta); err != nil {
				return u.failed(errors.New("cannot save beta preference"))
			}
		}
		u.set(func(s *State) { s.Beta = *beta })
	}
	_, st, err := u.check(ctx)
	return st, err
}

func (u *Updater) check(ctx context.Context) (Manifest, State, error) {
	if u.o.Source == "" {
		return Manifest{}, u.State(), fault.NoSource
	}
	st := u.set(func(s *State) { s.Phase = "checking"; s.Error = ""; s.Got = 0; s.Available = false })
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	m, err := u.manifest(ctx, st.Beta)
	if err != nil {
		failed, e := u.failed(err)
		return Manifest{}, failed, e
	}
	st = u.set(func(s *State) {
		s.Latest, s.Notes, s.Size = m.Version, m.Notes, m.asset().Size
		s.CheckedAt = time.Now().UnixMilli()
		s.Available = m.offered(s.Current, s.Beta)
		s.Phase = "idle"
	})
	return m, st, nil
}

func (u *Updater) Apply(ctx context.Context, force bool) (State, error) {
	if !u.operation.TryLock() {
		return u.State(), fault.UpdateBusy
	}
	defer u.operation.Unlock()
	if u.State().Phase == "restarting" {
		return u.State(), fault.UpdateBusy
	}
	m, st, err := u.check(ctx)
	if err != nil {
		return st, err
	}
	if !force && !st.Available {
		return st, fault.UpToDate
	}
	if u.o.Exe == "" || u.o.Restart == nil {
		return u.failed(errors.New("restart is not configured"))
	}
	if err = u.install(ctx, m); err != nil {
		return u.failed(err)
	}
	st = u.set(func(s *State) { s.Phase = "restarting"; s.Available = false })
	if err = u.o.Restart(); err != nil {
		return u.failed(errors.New("installed, restart failed"))
	}
	return st, nil
}
