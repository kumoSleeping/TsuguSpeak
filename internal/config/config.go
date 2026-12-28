package config

import (
	"flag"
	"os"
)

type Config struct {
	Listen, DataDir, AdminToken            string
	Mode, Bin, URL, PublicURL, Key, Secret string
	Port, TCP, UDP                         int
}

func Parse() Config {
	var c Config
	flag.StringVar(&c.Listen, "listen", env("LISTEN", ":8090"), "HTTP listen address")
	flag.StringVar(&c.DataDir, "data-dir", env("DATA_DIR", "./data"), "directory for persistent state")
	flag.StringVar(&c.AdminToken, "admin-token", env("ADMIN_TOKEN", ""), "admin bearer token for nickname sessions")
	flag.StringVar(&c.Mode, "livekit-mode", env("LIVEKIT_MODE", "embedded"), "embedded, external or disabled")
	flag.StringVar(&c.Bin, "livekit-bin", env("LIVEKIT_BIN", ""), "override bundled livekit-server")
	flag.StringVar(&c.URL, "livekit-url", env("LIVEKIT_URL", ""), "external LiveKit WebSocket URL")
	flag.StringVar(&c.PublicURL, "public-livekit-url", env("PUBLIC_LIVEKIT_URL", ""), "client-facing LiveKit WebSocket URL")
	flag.StringVar(&c.Key, "livekit-key", env("LIVEKIT_KEY", ""), "external LiveKit API key")
	flag.StringVar(&c.Secret, "livekit-secret", env("LIVEKIT_SECRET", ""), "external LiveKit API secret")
	flag.IntVar(&c.Port, "livekit-port", 7880, "local LiveKit signaling port")
	flag.IntVar(&c.TCP, "livekit-rtc-tcp", 7881, "RTC TCP port")
	flag.IntVar(&c.UDP, "livekit-rtc-udp", 7882, "RTC UDP port")
	flag.Parse()
	return c
}

func env(key, fallback string) string {
	if v, ok := os.LookupEnv("TSUGUSPEAK_" + key); ok {
		return v
	}
	return fallback
}
