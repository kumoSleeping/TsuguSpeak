package update

import "os"

func replace(next, target string) error {
	return os.Rename(next, target)
}
