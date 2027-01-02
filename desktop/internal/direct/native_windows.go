package direct

import (
	"context"
	"encoding/json"
	"net/netip"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

func powershell(ctx context.Context, script string) ([]byte, error) {
	var dir [32768]uint16
	n, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetSystemDirectoryW").Call(uintptr(unsafe.Pointer(&dir[0])), uintptr(len(dir)))
	if n == 0 || n >= uintptr(len(dir)) {
		return nil, errCheck
	}
	bin := filepath.Join(syscall.UTF16ToString(dir[:]), "WindowsPowerShell", "v1.0", "powershell.exe")
	cmd := exec.CommandContext(ctx, bin, "-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference="Stop";[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;`+script)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Output()
}

type winRow struct {
	Index, Metric          int
	Name, Description, Via string
}

func winRoutes(ctx context.Context, prefix string) ([]winRow, error) {
	script := `
$adapters = @{}
Get-NetAdapter -Physical | Where-Object {$_.Status -eq 'Up'} | ForEach-Object { $adapters[[int]$_.ifIndex] = $_ }
$rows = @(Get-NetRoute -AddressFamily IPv4 -PolicyStore ActiveStore | Where-Object {$_.DestinationPrefix -eq '` + prefix + `'} | ForEach-Object {
    $a = $adapters[[int]$_.InterfaceIndex]
    [pscustomobject]@{ Index=[int]$_.InterfaceIndex; Name=[string]$a.Name; Description=[string]$a.InterfaceDescription; Via=$_.NextHop; Metric=([int]$_.RouteMetric + [int]$_.InterfaceMetric) }
})
ConvertTo-Json -Compress -InputObject $rows`
	data, err := powershell(ctx, script)
	var rows []winRow
	if err != nil || json.Unmarshal(data, &rows) != nil {
		return nil, errCheck
	}
	return rows, nil
}

func (native) gateway(ctx context.Context) (gateway, error) {
	rows, err := winRoutes(ctx, "0.0.0.0/0")
	if err != nil {
		return gateway{}, err
	}
	var options []gateway
	for _, row := range rows {
		via, err := netip.ParseAddr(row.Via)
		if err != nil {
			continue
		}
		options = append(options, gateway{Name: row.Name, Description: row.Description, Physical: row.Name != "", Index: row.Index, Via: via, Metric: row.Metric})
	}
	return choose(options)
}

func (native) inspect(ctx context.Context, r Record) (state, error) {
	rows, err := winRoutes(ctx, r.IP.String()+"/32")
	if err != nil {
		return missing, err
	}
	if len(rows) == 0 {
		return missing, nil
	}
	for _, row := range rows {
		if identify(r, row.Via, row.Index, "") == matching {
			return matching, nil
		}
	}
	return different, nil
}

func elevated(ctx context.Context, args []string) error {
	// The elevated executable is route.exe, never an interpreter or the GUI.
	script := `$route = [IO.Path]::Combine([Environment]::SystemDirectory,'route.exe')
$p = Start-Process -FilePath $route -ArgumentList '` + strings.Join(args, " ") + `' -Verb RunAs -Wait -PassThru
exit $p.ExitCode`
	if _, err := powershell(ctx, script); err != nil {
		return errChange
	}
	return nil
}

func (n native) replace(ctx context.Context, old, next Record) error {
	if err := n.change(ctx, old, false); err != nil {
		if cur, inspectErr := n.inspect(ctx, old); inspectErr != nil || cur != missing {
			return err
		}
	}
	return n.change(ctx, next, true)
}
