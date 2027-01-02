package direct

import (
	"context"
	"net"
	"net/netip"
	"runtime"
	"strconv"
)

const platform = runtime.GOOS

type native struct{}

// The elevation boundary accepts a validated tuple and a fixed operation.
// Hostnames, labels and arbitrary arguments never cross that boundary.
func routeArgs(os string, r Record, add bool) ([]string, error) {
	if !r.valid(os) {
		return nil, errRoute
	}
	op := "delete"
	if add {
		op = "add"
	}
	ip, gw := r.IP.String(), r.Via.String()
	switch os {
	case "linux":
		if !add {
			op = "del"
		}
		return []string{"-4", "route", op, ip + "/32", "via", gw, "dev", r.Name, "table", "main", "proto", "static", "metric", "7"}, nil
	case "darwin":
		return []string{"-n", op, "-host", ip, gw, "-ifp", r.Name}, nil
	case "windows":
		args := []string{op, ip, "mask", "255.255.255.255", gw}
		if add {
			args = append(args, "metric", "7")
		}
		return append(args, "if", strconv.Itoa(r.Index)), nil
	}
	return nil, errRoute
}

// A missing or changed interface is not evidence that we own its replacement.
func identify(r Record, via string, index int, name string) state {
	ip, err := netip.ParseAddr(via)
	if err == nil && r.Via == ip && r.Index == index && r.Name == name {
		return matching
	}
	return different
}

func (native) alive(r Record) bool {
	var iface *net.Interface
	var err error
	if r.Name != "" {
		iface, err = net.InterfaceByName(r.Name)
	} else {
		iface, err = net.InterfaceByIndex(r.Index)
	}
	if err != nil || iface.Index != r.Index {
		return false
	}
	return onLink(iface, r.Via)
}

func (native) change(ctx context.Context, r Record, add bool) error {
	args, err := routeArgs(platform, r, add)
	if err != nil {
		return err
	}
	return elevated(ctx, args)
}
