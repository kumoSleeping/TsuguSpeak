package update

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// Windows permits renaming a running executable. Use MyGo's old-file
// convention so its startup cleanup can unlink the image after exit.
func replace(next, target string) error {
	dir := filepath.Dir(target)
	old := filepath.Join(dir, "."+filepath.Base(target)+".old-"+filepath.Base(filepath.Dir(next)))
	if err := os.Rename(target, old); err != nil {
		return err
	}
	if err := os.Rename(next, target); err != nil {
		if rollback := os.Rename(old, target); rollback != nil {
			return errors.Join(err, fmt.Errorf("restore %s: %w", old, rollback))
		}
		return err
	}
	return nil
}
