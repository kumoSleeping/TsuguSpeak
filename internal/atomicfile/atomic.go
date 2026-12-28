package atomicfile

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
)

func Write(path string, mode os.FileMode, write func(io.Writer) error) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".tsuguspeak-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = write(f); err == nil {
		err = f.Chmod(mode)
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}

func JSON(path string, value any) error {
	return Write(path, 0600, func(w io.Writer) error { return json.NewEncoder(w).Encode(value) })
}
