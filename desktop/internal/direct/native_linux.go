package direct

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
)

type linuxRow struct {
	Dst      string
	Dev      string
	Gateway  string
	Protocol string
	Metric   int
}

func linuxIP() (string, error) {
	for _, path := range []string{"/usr/sbin/ip", "/usr/bin/ip", "/sbin/ip"} {
		if _, err := os.Stat(path); err == nil {
			return path, nil
		}
	}
	return "", errors.New("缺少 iproute2，可复制直连规则")
}

func routes(ctx context.Context, dst string) ([]linuxRow, error) {
	ip, err := linuxIP()
	if err != nil {
		return nil, err
	}
	b, err := exec.CommandContext(ctx, ip, "-j", "-4", "route", "show", "table", "main", "exact", dst).Output()
	var rows []linuxRow
	if err != nil || json.Unmarshal(b, &rows) != nil {
		return nil, errCheck
	}
	return rows, nil
}

func (native) gateway(ctx context.Context) (gateway, error) {
	rows, err := routes(ctx, "default")
	if err != nil {
		return gateway{}, err
	}
	var options []gateway
	for _, row := range rows {
		if !namePattern.MatchString(row.Dev) {
			continue
		}
		iface, err := net.InterfaceByName(row.Dev)
		if err != nil {
			continue
		}
		via, err := netip.ParseAddr(row.Gateway)
		if err != nil || !onLink(iface, via) {
			continue
		}
		_, err = os.Stat(filepath.Join("/sys/class/net", row.Dev, "device"))
		options = append(options, gateway{Name: row.Dev, Index: iface.Index, Via: via, Metric: row.Metric, Physical: err == nil})
	}
	return choose(options)
}

func (native) inspect(ctx context.Context, r Record) (state, error) {
	rows, err := routes(ctx, r.IP.String()+"/32")
	if err != nil {
		return missing, err
	}
	if len(rows) == 0 {
		return missing, nil
	}
	for _, row := range rows {
		if row.Protocol != "static" || row.Metric != 7 || row.Dev != r.Name {
			continue
		}
		if iface, err := net.InterfaceByName(row.Dev); err == nil && identify(r, row.Gateway, iface.Index, row.Dev) == matching {
			return matching, nil
		}
	}
	return different, nil
}

func elevated(ctx context.Context, args []string) error {
	ip, err := linuxIP()
	if err != nil {
		return err
	}
	if _, err := os.Stat("/usr/bin/pkexec"); err != nil {
		return errors.New("缺少 pkexec，请使用下方直连规则")
	}
	if exec.CommandContext(ctx, "/usr/bin/pkexec", append([]string{ip}, args...)...).Run() != nil {
		return errChange
	}
	return nil
}

func (native) replace(ctx context.Context, old, next Record) error {
	if !old.valid(platform) {
		return errRoute
	}
	args, err := routeArgs(platform, next, true)
	if err != nil {
		return err
	}
	args[2] = "replace"
	return elevated(ctx, args)
}
