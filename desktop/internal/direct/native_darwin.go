package direct

import (
	"context"
	"net"
	"net/netip"
	"os/exec"
	"strconv"
	"strings"
)

func (native) gateway(ctx context.Context) (gateway, error) {
	ports, err := exec.CommandContext(ctx, "/usr/sbin/networksetup", "-listallhardwareports").Output()
	if err != nil {
		return gateway{}, errGateway
	}
	hardware := map[string]string{}
	desc := ""
	for line := range strings.Lines(string(ports)) {
		if value, ok := strings.CutPrefix(line, "Hardware Port: "); ok {
			desc = strings.TrimSpace(value)
		}
		if value, ok := strings.CutPrefix(line, "Device: "); ok {
			hardware[strings.TrimSpace(value)] = desc
		}
	}
	rows, err := macTable(ctx)
	if err != nil {
		return gateway{}, err
	}
	var options []gateway
	for _, row := range rows {
		if row[0] != "default" || !isEthernet(row[3]) {
			continue
		}
		iface, err := net.InterfaceByName(row[3])
		if err != nil {
			continue
		}
		via, err := netip.ParseAddr(row[1])
		if err != nil || !onLink(iface, via) {
			continue
		}
		desc := hardware[row[3]]
		options = append(options, gateway{Name: row[3], Description: desc, Index: iface.Index, Via: via, Physical: desc != ""})
	}
	return choose(options)
}

func macTable(ctx context.Context) ([][]string, error) {
	data, err := exec.CommandContext(ctx, "/usr/sbin/netstat", "-rn", "-f", "inet").Output()
	if err != nil {
		return nil, errCheck
	}
	var rows [][]string
	for line := range strings.Lines(string(data)) {
		if fields := strings.Fields(line); len(fields) >= 4 {
			rows = append(rows, fields)
		}
	}
	return rows, nil
}

func (native) inspect(ctx context.Context, r Record) (state, error) {
	rows, err := macTable(ctx)
	if err != nil {
		return missing, err
	}
	for _, row := range rows {
		if strings.TrimSuffix(row[0], "/32") != r.IP.String() {
			continue
		}
		if !strings.Contains(row[2], "H") || !strings.Contains(row[2], "S") || strings.Contains(row[2], "I") {
			return different, nil
		}
		iface, err := net.InterfaceByName(row[3])
		if err != nil {
			return different, nil
		}
		return identify(r, row[1], iface.Index, row[3]), nil
	}
	return missing, nil
}

func elevated(ctx context.Context, args []string) error {
	// routeArgs supplies only fixed flags, two IPv4 literals and an enN interface.
	script := "do shell script " + strconv.Quote("/sbin/route "+strings.Join(args, " ")) + " with administrator privileges"
	if exec.CommandContext(ctx, "/usr/bin/osascript", "-e", script).Run() != nil {
		return errChange
	}
	return nil
}

func (native) replace(ctx context.Context, old, next Record) error {
	delArgs, err := routeArgs(platform, old, false)
	if err != nil {
		return err
	}
	addArgs, err := routeArgs(platform, next, true)
	if err != nil {
		return err
	}
	// Both commands use strictly validated routeArgs tuples and share one elevation prompt.
	cmd := "/sbin/route " + strings.Join(delArgs, " ") + " ; /sbin/route " + strings.Join(addArgs, " ")
	script := "do shell script " + strconv.Quote(cmd) + " with administrator privileges"
	if exec.CommandContext(ctx, "/usr/bin/osascript", "-e", script).Run() != nil {
		return errChange
	}
	return nil
}
