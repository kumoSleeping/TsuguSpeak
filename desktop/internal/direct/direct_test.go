package direct

import (
	"context"
	"errors"
	"net/netip"
	"slices"
	"strings"
	"testing"
)

func TestRules(t *testing.T) {
	lookup := func(_ context.Context, network, host string) ([]netip.Addr, error) {
		if network != "ip4" || host != "ts.example.com" {
			t.Fatalf("unexpected lookup for %s %s", network, host)
		}
		var out []netip.Addr
		for _, v := range []string{"8.8.8.8", "192.168.1.5", "198.18.0.7", "100.64.1.1", "127.0.0.1", "8.8.8.8", "1.1.1.1", "::1", "fe80::1", "169.254.1.1", "203.0.113.3", "240.0.0.1", "224.0.0.1", "10.1.2.3", "172.18.0.1", "0.0.0.0"} {
			out = append(out, netip.MustParseAddr(v))
		}
		return out, nil
	}
	target, err := Resolve(t.Context(), "TS.Example.com.", lookup)
	want := []string{"DOMAIN,ts.example.com,DIRECT", "IP-CIDR,1.1.1.1/32,DIRECT,no-resolve", "IP-CIDR,8.8.8.8/32,DIRECT,no-resolve"}
	if err != nil || !slices.Equal(target.Rules(), want) {
		t.Fatal(target.Rules(), err)
	}
	for os, name := range map[string]string{"windows": "TsuguSpeak.exe", "darwin": "TsuguSpeak", "linux": "tsuguspeak-desktop"} {
		script := target.Script(os)
		for _, rule := range append(want, "PROCESS-NAME,"+name+",DIRECT") {
			if strings.Count(script, rule) != 1 {
				t.Fatalf("%s missing %s", os, rule)
			}
		}
	}
	literal, err := Resolve(t.Context(), "1.1.1.1", nil)
	if err != nil || !slices.Equal(literal.Rules(), want[1:2]) {
		t.Fatal(literal, err)
	}
	for _, raw := range []string{"127.0.0.1", "192.168.1.2", "198.18.0.5", "::1", "2001:db8::1", "bad,domain", "bad\nhost"} {
		got, _ := Resolve(t.Context(), raw, nil)
		if len(got.Rules()) != 0 {
			t.Fatal(raw, got)
		}
	}
}

func physical() gateway {
	return gateway{Name: "en0", Index: 4, Physical: true, Via: netip.MustParseAddr("192.168.2.1"), Metric: 50}
}

func TestDefaultUsesPhysicalAdapter(t *testing.T) {
	best := physical()
	backup := best
	backup.Metric = 100
	backup.Index = 2
	var rejected []gateway
	for _, name := range []string{"utun3", "tun0", "Wintun", "tailscale0", "wg0", "docker0", "veth8", "ppp0", "VirtualBox Ethernet", "WireGuard", "Clash Meta", "tap1", "bridge0"} {
		g := best
		g.Name = name
		g.Metric = 1
		rejected = append(rejected, g)
	}
	soft := best
	soft.Physical = false
	alias := best
	alias.Description = "Tailscale Tunnel"
	noHop := best
	noHop.Via = netip.IPv4Unspecified()
	rejected = append(rejected, soft, alias, noHop)
	if _, err := choose(rejected); !errors.Is(err, errGateway) {
		t.Fatal("accepted nonphysical route", err)
	}
	if got, err := choose(append(rejected, backup, best)); err != nil || got != best {
		t.Fatal(got, err)
	}
}

func TestNativeAddressScope(t *testing.T) {
	r := Record{IP: netip.MustParseAddr("1.1.1.1"), Via: physical().Via, Name: "en0", Index: 4}
	for _, tc := range []struct{ os, name, add, del string }{
		{"windows", "", "add 1.1.1.1 mask 255.255.255.255 192.168.2.1 metric 7 if 4", "delete 1.1.1.1 mask 255.255.255.255 192.168.2.1 if 4"},
		{"darwin", "en0", "-n add -host 1.1.1.1 192.168.2.1 -ifp en0", "-n delete -host 1.1.1.1 192.168.2.1 -ifp en0"},
		{"linux", "eth0", "-4 route add 1.1.1.1/32 via 192.168.2.1 dev eth0 table main proto static metric 7", "-4 route del 1.1.1.1/32 via 192.168.2.1 dev eth0 table main proto static metric 7"},
	} {
		r.Name = tc.name
		for add, want := range map[bool]string{true: tc.add, false: tc.del} {
			args, err := routeArgs(tc.os, r, add)
			if err != nil || strings.Join(args, " ") != want {
				t.Fatalf("%s: %q %v", tc.os, args, err)
			}
			for _, mutate := range []func(*Record){
				func(r *Record) { r.Index = 0 }, func(r *Record) { r.Via = r.IP }, func(r *Record) { r.Via = netip.IPv4Unspecified() },
				func(r *Record) { r.Name = "tun1" }, func(r *Record) { r.Name = "en0 +extra" },
				func(r *Record) { r.IP = netip.MustParseAddr("10.1.2.3") }, func(r *Record) { r.IP = netip.MustParseAddr("::1") },
			} {
				bad := r
				mutate(&bad)
				if _, err := routeArgs(tc.os, bad, add); err == nil {
					t.Fatal("invalid parameters accepted", tc.os, bad)
				}
			}
		}
	}
}

type fakeRoutes struct {
	current   state
	installed *Record
	gw        gateway
	gwErr     error
	isAlive   *bool
	changes   []bool
	replaces  [][2]Record
	fail      bool
	replaceFn func(old, next Record) error
}

func (f *fakeRoutes) gateway(context.Context) (gateway, error) {
	if f.gwErr != nil {
		return gateway{}, f.gwErr
	}
	if f.gw.Index != 0 {
		return f.gw, nil
	}
	return physical(), nil
}
func (f *fakeRoutes) inspect(_ context.Context, r Record) (state, error) {
	if f.current != matching {
		return f.current, nil
	}
	if f.installed != nil {
		if *f.installed == r {
			return matching, nil
		}
		return different, nil
	}
	return f.current, nil
}
func (f *fakeRoutes) alive(Record) bool {
	if f.isAlive != nil {
		return *f.isAlive
	}
	return true
}
func (f *fakeRoutes) change(_ context.Context, r Record, add bool) error {
	f.changes = append(f.changes, add)
	if f.fail {
		return errChange
	}
	if add {
		f.current = matching
		rec := r
		f.installed = &rec
	} else {
		f.current = missing
		f.installed = nil
	}
	return nil
}
func (f *fakeRoutes) replace(_ context.Context, old, next Record) error {
	f.replaces = append(f.replaces, [2]Record{old, next})
	if f.replaceFn != nil {
		return f.replaceFn(old, next)
	}
	if f.fail {
		return errChange
	}
	f.current = matching
	rec := next
	f.installed = &rec
	if f.isAlive != nil {
		*f.isAlive = true
	}
	return nil
}

func TestRouteOwnershipAcrossRestarts(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	table := &fakeRoutes{current: different}
	restart := func() *Manager { m := New(dir); m.system = table; return m }
	m := restart()
	ip := netip.MustParseAddr("1.1.1.1")
	add := func() error {
		_, err := m.Enable(ctx, "https://ts.example", Target{IPs: []netip.Addr{ip}}, ip)
		return err
	}
	if err := add(); !errors.Is(err, errExisting) || len(table.changes) > 0 || m.Pending() {
		t.Fatal("existing route changed", err)
	}
	table.current = missing
	table.fail = true
	if err := add(); err == nil || m.Pending() {
		t.Fatal("declined change retained")
	}
	table.fail = false
	if err := add(); err != nil || !m.Pending() {
		t.Fatal("missing journal", err)
	}
	table.fail = true
	if _, err := restart().Disable(ctx); err == nil || !m.Pending() {
		t.Fatal("cleanup failure lost journal")
	}
	table.fail = false
	if _, err := restart().Disable(ctx); err != nil || m.Pending() || table.current != missing {
		t.Fatal("recovery failed", err)
	}
	if err := add(); err != nil {
		t.Fatal(err)
	}
	table.current = different
	if _, err := restart().Disable(ctx); err != nil || m.Pending() || table.current != different {
		t.Fatal("replacement changed", err)
	}
}

func TestRestoreAcrossAppRestartAndReboot(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	table := &fakeRoutes{current: missing}
	restart := func() *Manager { m := New(dir); m.system = table; return m }
	ip := netip.MustParseAddr("1.1.1.1")
	m := restart()
	if _, err := m.Enable(ctx, "https://ts.example", Target{IPs: []netip.Addr{ip}}, ip); err != nil {
		t.Fatal(err)
	}
	// Normal app restart: kernel route is still matching, zero change calls needed.
	table.changes = nil
	r, err := restart().Restore(ctx)
	if err != nil || r.IP != ip || len(table.changes) != 0 || !restart().Pending() {
		t.Fatalf("app restart lost active route: r=%+v err=%v changes=%v", r, err, table.changes)
	}
	// OS reboot: kernel route was flushed (missing), Restore re-applies saved preference.
	table.current = missing
	r, err = restart().Restore(ctx)
	if err != nil || r.IP != ip || len(table.changes) != 1 || !table.changes[0] || table.current != matching {
		t.Fatalf("os reboot failed to re-apply route: r=%+v err=%v changes=%v", r, err, table.changes)
	}
}

func TestStaleRouteDetectionAndRepair(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	oldGW := physical()
	newGW := gateway{Name: "en0", Index: 4, Physical: true, Via: netip.MustParseAddr("192.168.0.1"), Metric: 50}
	alive := true
	table := &fakeRoutes{current: missing, gw: oldGW, isAlive: &alive}
	restart := func() *Manager { m := New(dir); m.system = table; return m }
	ip := netip.MustParseAddr("1.1.1.1")

	m := restart()
	if _, err := m.Enable(ctx, "https://ts.example", Target{IPs: []netip.Addr{ip}}, ip); err != nil {
		t.Fatal(err)
	}
	if _, stale := m.IsStale(); stale {
		t.Fatal("fresh route reported stale")
	}

	// Simulate switching router/Wi-Fi: old gateway is no longer on-link, but old kernel route remains.
	alive = false
	table.gw = newGW
	rec, stale := m.IsStale()
	if !stale || rec.Via != oldGW.Via {
		t.Fatalf("expected stale route with old gateway, got rec=%+v stale=%v", rec, stale)
	}

	// Offline during stale Restore: keep saved record and return errStale.
	table.gwErr = errGateway
	r, err := restart().Restore(ctx)
	if !errors.Is(err, errStale) || r.Via != oldGW.Via || !restart().Pending() {
		t.Fatalf("offline stale restore: r=%+v err=%v pending=%v", r, err, restart().Pending())
	}
	table.gwErr = nil

	// User cancels Repair elevation while old route remains in kernel: journal stays intact on old route.
	table.fail = true
	table.replaceFn = func(old, next Record) error { return errChange }
	r, err = m.Repair(ctx)
	if !errors.Is(err, errChange) || r.Via != oldGW.Via || !m.Pending() {
		t.Fatalf("cancelled repair lost old route: r=%+v err=%v pending=%v", r, err, m.Pending())
	}
	table.fail = false
	table.replaceFn = nil

	// Successful Repair replaces stale route in one call and updates journal to new gateway.
	table.replaces = nil
	r, err = m.Repair(ctx)
	if err != nil || r.Via != newGW.Via || len(table.replaces) != 1 || table.replaces[0][0].Via != oldGW.Via || table.replaces[0][1].Via != newGW.Via {
		t.Fatalf("repair failed: r=%+v err=%v replaces=%+v", r, err, table.replaces)
	}
	if _, stale := m.IsStale(); stale {
		t.Fatal("repaired route still stale")
	}

	// Simulate another network switch before app restart: Restore replaces stale route in one call.
	thirdGW := gateway{Name: "en0", Index: 4, Physical: true, Via: netip.MustParseAddr("10.0.0.1"), Metric: 50}
	alive = false
	table.gw = thirdGW
	table.replaces = nil
	r, err = restart().Restore(ctx)
	if err != nil || r.Via != thirdGW.Via || len(table.replaces) != 1 || table.replaces[0][0].Via != newGW.Via || table.replaces[0][1].Via != thirdGW.Via {
		t.Fatalf("restore stale replace failed: r=%+v err=%v replaces=%+v", r, err, table.replaces)
	}
}
