package direct

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

var (
	errGateway  = errors.New("未找到可用的物理 IPv4 网关，请复制直连规则")
	errRoute    = errors.New("主机路由参数无效")
	errExisting = errors.New("该地址已有主机路由，已保留原设置")
	errStale    = errors.New("当前网络已切换，旧直连路由已失效")
	errCheck    = errors.New("无法核对系统路由，请稍后重试")
	errChange   = errors.New("系统未授权或路由操作失败")
	namePattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$`)
	tunnel      = regexp.MustCompile(`(?i)^(utun|tun|tap|wintun|tailscale|wg|ppp|awdl|llw|ipsec|gif|stf|lo[0-9]*$|veth|docker|bridge|br-|virbr|vbox|vmnet|zt|vxlan|ipip|gre)|wireguard|openvpn|vpn|tunnel|wintun|tailscale|virtual|zerotier|mihomo|clash|hyper-v|loopback|surge|sing-box`)
)

// A system-reported hardware adapter is required in addition to name and
// link checks. A full tunnel can itself advertise a lower-metric default.
type gateway struct {
	Name, Description string
	Index             int
	Via               netip.Addr
	Metric            int
	Physical          bool
}

func usableGateway(ip netip.Addr) bool {
	return ip.Is4() && ip.IsGlobalUnicast() && ip.As4()[0] != 0 && ip.As4()[0] < 224
}

func choose(all []gateway) (gateway, error) {
	var best gateway
	for _, g := range all {
		if !g.Physical || !usableGateway(g.Via) || g.Index <= 0 || g.Name == "" ||
			tunnel.MatchString(g.Name) || tunnel.MatchString(g.Description) {
			continue
		}
		if best.Index == 0 || g.Metric < best.Metric {
			best = g
		}
	}
	if best.Index == 0 {
		return best, errGateway
	}
	return best, nil
}

func onLink(iface *net.Interface, via netip.Addr) bool {
	if iface == nil || iface.Flags&net.FlagUp == 0 || iface.Flags&(net.FlagLoopback|net.FlagPointToPoint) != 0 || len(iface.HardwareAddr) != 6 {
		return false
	}
	addrs, err := iface.Addrs()
	if err != nil {
		return false
	}
	for _, a := range addrs {
		if p, e := netip.ParsePrefix(a.String()); e == nil && p.Addr() != via && p.Contains(via) {
			return true
		}
	}
	return false
}

// Record is the exact tuple that may be removed. It never stores a command
// or credentials. On Windows only the numeric interface index is needed.
type Record struct {
	Origin string
	IP     netip.Addr
	Via    netip.Addr
	Name   string
	Index  int
}

func (r Record) valid(platform string) bool {
	if !public(r.IP) || !usableGateway(r.Via) || r.IP == r.Via || r.Index <= 0 || r.Index > 2147483647 {
		return false
	}
	switch platform {
	case "linux":
		return namePattern.MatchString(r.Name) && !tunnel.MatchString(r.Name)
	case "darwin":
		return isEthernet(r.Name)
	case "windows":
		return r.Name == ""
	}
	return false
}

type state int

const (
	missing state = iota
	matching
	different
)

type system interface {
	gateway(context.Context) (gateway, error)
	inspect(context.Context, Record) (state, error)
	alive(Record) bool
	change(context.Context, Record, bool) error
	replace(context.Context, Record, Record) error
}

type Manager struct {
	mu     sync.Mutex
	file   string
	os     string
	system system
}

func (m *Manager) read() (Record, error) {
	data, err := os.ReadFile(m.file)
	if errors.Is(err, os.ErrNotExist) {
		return Record{}, nil
	}
	var r Record
	if err != nil || json.Unmarshal(data, &r) != nil || r.Origin == "" || !r.valid(m.os) {
		return Record{}, errRoute
	}
	return r, nil
}

func (m *Manager) Pending() bool {
	_, err := os.Stat(m.file)
	return !errors.Is(err, os.ErrNotExist)
}

func (m *Manager) clear() error {
	if err := os.Remove(m.file); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("无法清理路由记录: %w", err)
	}
	return nil
}

func (m *Manager) writeRecord(r Record, exclusive bool) error {
	flags := os.O_CREATE | os.O_WRONLY | os.O_TRUNC
	if exclusive {
		flags = os.O_CREATE | os.O_EXCL | os.O_WRONLY
	}
	f, err := os.OpenFile(m.file, flags, 0600)
	if err != nil {
		return err
	}
	if err = json.NewEncoder(f).Encode(r); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}

// Enable takes an address from the actual preview, never a raw route
// supplied by the page. Only one server IP is pinned at a time.
func (m *Manager) Enable(ctx context.Context, origin string, t Target, ip netip.Addr) (Record, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !public(ip) || origin == "" || !slices.Contains(t.IPs, ip) {
		return Record{}, errRoute
	}
	if old, err := m.read(); err != nil || old.Origin != "" {
		if err != nil {
			return Record{}, err
		}
		return old, errors.New("请先关闭上一个直连地址")
	}
	g, err := m.system.gateway(ctx)
	if err != nil {
		return Record{}, err
	}
	r := Record{Origin: origin, IP: ip, Via: g.Via, Index: g.Index, Name: g.Name}
	if m.os == "windows" {
		r.Name = ""
	}
	if !r.valid(m.os) {
		return Record{}, errRoute
	}
	before, err := m.system.inspect(ctx, r)
	if err != nil {
		return Record{}, err
	}
	if before != missing {
		return Record{}, errExisting
	}
	// Journal before requesting elevation, so even a process termination
	// between the OS change and verification leaves a recovery record.
	if err = m.writeRecord(r, true); err != nil {
		return Record{}, errors.Join(err, m.clear())
	}
	if err = m.system.change(ctx, r, true); err != nil {
		if ctx.Err() != nil {
			return r, err
		}
		return Record{}, errors.Join(err, m.clear())
	}
	after, err := m.system.inspect(ctx, r)
	if err != nil {
		return r, err
	}
	if after != matching {
		return Record{}, errors.Join(errCheck, m.clear())
	}
	return r, nil
}

// Disable is also used on startup. An absent or replaced route is never
// removed, even if the IP still matches the old server.
func (m *Manager) Disable(ctx context.Context) (Record, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, err := m.read()
	if err != nil || r.Origin == "" {
		return r, err
	}
	current, err := m.system.inspect(ctx, r)
	if err != nil {
		return r, err
	}
	if current == matching {
		if err = m.system.change(ctx, r, false); err != nil {
			return r, err
		}
		after, err := m.system.inspect(ctx, r)
		if err != nil {
			return r, err
		}
		if after == matching {
			return r, errCheck
		}
	}
	return Record{}, m.clear()
}

// IsStale reports whether a saved host route's gateway is no longer on-link
// on its recorded physical interface (for example after switching Wi-Fi or
// routers). It inspects local interfaces in-process without prompting or
// spawning a subprocess, so periodic status checks can call it safely.
func (m *Manager) IsStale() (Record, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, err := m.read()
	if err != nil || r.Origin == "" {
		return Record{}, false
	}
	if m.system.alive(r) {
		return r, false
	}
	return r, true
}

// Restore syncs a previously enabled host route on launch. When the kernel
// route is still present and on-link (normal app restart or self-update), it
// returns immediately without prompting for elevation. When the OS rebooted or
// the physical gateway changed while TUN bypass was left enabled, it re-applies
// the saved route onto the current physical gateway.
func (m *Manager) Restore(ctx context.Context) (Record, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, err := m.read()
	if err != nil {
		_ = m.clear()
		return Record{}, nil
	}
	if r.Origin == "" {
		return Record{}, nil
	}
	current, err := m.system.inspect(ctx, r)
	if err != nil {
		return Record{}, err
	}
	if current == matching {
		if m.system.alive(r) {
			return r, nil
		}
		return m.repoint(ctx, r, true)
	}
	if current == different {
		return Record{}, m.clear()
	}
	return m.repoint(ctx, r, false)
}

// Repair updates a saved host route onto the current physical gateway after a
// network switch, replacing a stale kernel entry in one elevated step.
func (m *Manager) Repair(ctx context.Context) (Record, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, err := m.read()
	if err != nil || r.Origin == "" {
		return Record{}, err
	}
	current, err := m.system.inspect(ctx, r)
	if err != nil {
		return r, err
	}
	switch current {
	case matching:
		if m.system.alive(r) {
			return r, nil
		}
		return m.repoint(ctx, r, true)
	case missing:
		return m.repoint(ctx, r, false)
	default:
		return Record{}, errors.Join(errExisting, m.clear())
	}
}

func (m *Manager) repoint(ctx context.Context, r Record, deleteOld bool) (Record, error) {
	g, err := m.system.gateway(ctx)
	if err != nil {
		// Keep the saved preference while offline; when the stale route is still
		// present in the kernel table, report it so the UI can flag it as stale.
		if deleteOld {
			return r, errStale
		}
		return Record{}, err
	}
	next := Record{Origin: r.Origin, IP: r.IP, Via: g.Via, Index: g.Index, Name: g.Name}
	if m.os == "windows" {
		next.Name = ""
	}
	if !next.valid(m.os) {
		if deleteOld {
			return r, errRoute
		}
		return Record{}, errRoute
	}
	if deleteOld {
		if next == r {
			return r, nil
		}
		if err = m.system.replace(ctx, r, next); err != nil {
			// Verify what remains in the kernel table before modifying the journal.
			if after, inspectErr := m.system.inspect(ctx, next); inspectErr == nil && after == matching {
				_ = m.writeRecord(next, false)
				return next, nil
			}
			if oldState, inspectErr := m.system.inspect(ctx, r); inspectErr == nil && oldState == matching {
				return r, err
			}
			if ctx.Err() != nil {
				return r, err
			}
			return Record{}, errors.Join(err, m.clear())
		}
		after, err := m.system.inspect(ctx, next)
		if err != nil {
			_ = m.writeRecord(next, false)
			return next, err
		}
		if after != matching {
			if oldState, inspectErr := m.system.inspect(ctx, r); inspectErr == nil && oldState == matching {
				return r, errCheck
			}
			return Record{}, errors.Join(errCheck, m.clear())
		}
		if err = m.writeRecord(next, false); err != nil {
			return next, err
		}
		return next, nil
	}
	stateNext, err := m.system.inspect(ctx, next)
	if err != nil {
		return Record{}, err
	}
	if stateNext == matching {
		_ = m.writeRecord(next, false)
		return next, nil
	}
	if stateNext == different {
		return Record{}, m.clear()
	}
	if err = m.writeRecord(next, false); err != nil {
		return Record{}, err
	}
	if err = m.system.change(ctx, next, true); err != nil {
		if ctx.Err() != nil {
			return Record{}, err
		}
		return Record{}, errors.Join(err, m.clear())
	}
	after, err := m.system.inspect(ctx, next)
	if err != nil {
		return next, err
	}
	if after != matching {
		return Record{}, errors.Join(errCheck, m.clear())
	}
	return next, nil
}

func isEthernet(name string) bool {
	s, ok := strings.CutPrefix(name, "en")
	return ok && len(s) > 0 && len(s) <= 5 && strings.Trim(s, "0123456789") == ""
}

var cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

// HasActiveTUN reports whether an active proxy TUN interface (such as Clash,
// Mihomo, Surge or Sing-box utun/tun/wintun) currently carries an IPv4 address.
// Tailscale/CGNAT mesh interfaces (100.64.0.0/10) and IPv6-only macOS system
// utun devices are ignored.
func HasActiveTUN() bool {
	ifaces, err := net.Interfaces()
	if err != nil {
		return false
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 || !tunnel.MatchString(iface.Name) {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			var ip netip.Addr
			if p, err := netip.ParsePrefix(a.String()); err == nil {
				ip = p.Addr()
			} else if parsed, err := netip.ParseAddr(a.String()); err == nil {
				ip = parsed
			}
			if !ip.Is4() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || cgnatPrefix.Contains(ip) {
				continue
			}
			return true
		}
	}
	return false
}

func New(dir string) *Manager {
	return &Manager{file: filepath.Join(dir, "host-route.json"), os: platform, system: native{}}
}
