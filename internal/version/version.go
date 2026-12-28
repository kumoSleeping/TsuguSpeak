package version

import "crypto/rand"

var (
	Version = "0.1.0"
	Commit  = "dev"
	// A fresh process must be distinguishable even after a restart of the same build.
	BuildID = Commit + "-" + rand.Text()[:10]
)
