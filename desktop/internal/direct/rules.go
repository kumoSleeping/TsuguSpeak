// Package direct owns the desktop client's optional IPv4 host route and
// generates rules users can install in their own proxy client instead.
package direct

import (
	"context"
	"encoding/json"
	"errors"
	"net/netip"
	"slices"
	"strings"

	"golang.org/x/net/idna"
)

var reserved = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
}

func public(ip netip.Addr) bool {
	return ip.Is4() && ip.IsGlobalUnicast() && !ip.IsPrivate() &&
		!slices.ContainsFunc(reserved, func(block netip.Prefix) bool { return block.Contains(ip) })
}

type Target struct {
	Host string
	IPs  []netip.Addr
}

type Lookup func(context.Context, string, string) ([]netip.Addr, error)

func Resolve(ctx context.Context, host string, lookup Lookup) (Target, error) {
	var t Target
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if ip, err := netip.ParseAddr(host); err == nil {
		if public(ip) {
			t.IPs = []netip.Addr{ip}
		}
		return t, nil
	}
	domain, err := idna.Lookup.ToASCII(host)
	if err != nil || domain == "" || strings.ContainsAny(domain, ",\r\n /") {
		return t, errors.New("域名无效")
	}
	t.Host = domain
	addrs, err := lookup(ctx, "ip4", domain)
	if err != nil {
		return t, errors.New("域名解析失败，仍可复制域名规则")
	}
	for _, ip := range addrs {
		if ip = ip.Unmap(); public(ip) {
			t.IPs = append(t.IPs, ip)
		}
	}
	slices.SortFunc(t.IPs, netip.Addr.Compare)
	t.IPs = slices.Compact(t.IPs)
	return t, nil
}

func Process(os string) string {
	name := map[string]string{"windows": "TsuguSpeak.exe", "darwin": "TsuguSpeak", "linux": "tsuguspeak-desktop"}[os]
	if name == "" {
		return ""
	}
	return "PROCESS-NAME," + name + ",DIRECT"
}

func (t Target) Rules() []string {
	var rules []string
	if t.Host != "" {
		rules = append(rules, "DOMAIN,"+t.Host+",DIRECT")
	}
	for _, ip := range t.IPs {
		if public(ip) {
			rules = append(rules, "IP-CIDR,"+ip.String()+"/32,DIRECT,no-resolve")
		}
	}
	return rules
}

// Verge's global extension script runs on each subscription refresh.
func (t Target) Script(os string) string {
	rules := append(t.Rules(), Process(os))
	js, _ := json.MarshalIndent(rules, "  ", "  ")
	return "function main(config) {\n  const direct = " + string(js) + ";\n  config.rules = direct.concat((config.rules || []).filter(r => !direct.includes(r)));\n  return config;\n}"
}
