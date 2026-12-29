package config

import (
	"flag"
	"os"
	"strconv"
)

type Config struct {
	Command                                        []string
	Version                                        bool
	UpdateSource                                   string
	UpdateBeta                                     bool
	RestartMode                                    string
	Listen, DataDir, AdminToken                    string
	Mode, Bin, URL, PublicURL, NodeIP, Key, Secret string
	Port, TCP, UDP                                 int
}

const defaultMediaRate = 1000

// The HTTP handler snapshots this process setting once when mounting its routes.
var mediaRate = defaultMediaRate

func MediaRateKbps() int { return mediaRate }

func Parse() Config {
	var c Config
	rate, err := strconv.Atoi(env("MEDIA_RATE_KBPS", "1000"))
	if err != nil || rate < 0 {
		rate = defaultMediaRate
	}
	flag.IntVar(&mediaRate, "media-rate-kbps", rate, "shared HTTP media rate per direction in kbps (0 disables pacing)")
	flag.StringVar(&c.Listen, "listen", env("LISTEN", ":8090"), "HTTP listen address")
	flag.StringVar(&c.DataDir, "data-dir", env("DATA_DIR", "./data"), "directory for persistent state")
	flag.StringVar(&c.AdminToken, "admin-token", env("ADMIN_TOKEN", ""), "admin bearer token for automation")
	flag.StringVar(&c.Mode, "livekit-mode", env("LIVEKIT_MODE", "embedded"), "embedded, external or disabled")
	flag.StringVar(&c.Bin, "livekit-bin", env("LIVEKIT_BIN", ""), "override bundled livekit-server")
	flag.StringVar(&c.URL, "livekit-url", env("LIVEKIT_URL", ""), "external LiveKit WebSocket URL")
	flag.StringVar(&c.PublicURL, "public-livekit-url", env("PUBLIC_LIVEKIT_URL", ""), "client-facing LiveKit WebSocket URL")
	flag.StringVar(&c.NodeIP, "livekit-node-ip", env("LIVEKIT_NODE_IP", ""), "public IP advertised by embedded LiveKit ICE candidates")
	flag.StringVar(&c.Key, "livekit-key", env("LIVEKIT_KEY", ""), "external LiveKit API key")
	flag.StringVar(&c.Secret, "livekit-secret", env("LIVEKIT_SECRET", ""), "external LiveKit API secret")
	flag.IntVar(&c.Port, "livekit-port", 7880, "local LiveKit signaling port")
	flag.IntVar(&c.TCP, "livekit-rtc-tcp", 7881, "RTC TCP port")
	flag.IntVar(&c.UDP, "livekit-rtc-udp", 7882, "RTC UDP port")
	beta, _ := strconv.ParseBool(env("UPDATE_BETA", "false"))
	flag.BoolVar(&c.Version, "version", false, "print the version and exit")
	flag.StringVar(&c.UpdateSource, "update-source", env("UPDATE_SOURCE", ""), "github:owner/repo or manifest URL")
	flag.BoolVar(&c.UpdateBeta, "update-beta", beta, "include prereleases by default")
	flag.StringVar(&c.RestartMode, "restart-mode", env("RESTART_MODE", "exec"), "hot restart using exec or systemd")
	args := os.Args[1:]
	if len(args) >= 3 && args[0] == "master" {
		args = append(append([]string{}, args[3:]...), args[:3]...)
	}
	flag.CommandLine.Parse(args)
	if mediaRate < 0 {
		mediaRate = defaultMediaRate
	}
	c.Command = flag.Args()
	return c
}

func env(key, fallback string) string {
	if v, ok := os.LookupEnv("TSUGUSPEAK_" + key); ok {
		return v
	}
	return fallback
}
