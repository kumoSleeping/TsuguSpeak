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
	change(context.Context, Record, bool) error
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
	f, err := os.OpenFile(m.file, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return Record{}, err
	}
	if err = json.NewEncoder(f).Encode(r); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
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

func isEthernet(name string) bool {
	s, ok := strings.CutPrefix(name, "en")
	return ok && len(s) > 0 && len(s) <= 5 && strings.Trim(s, "0123456789") == ""
}

func New(dir string) *Manager {
	return &Manager{file: filepath.Join(dir, "host-route.json"), os: platform, system: native{}}
}
