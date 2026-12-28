package update

import (
	"errors"

	"github.com/ebitengine/purego"
)

// RENAME_SWAP exchanges both complete bundles atomically. The old signed
// bundle ends up in the staging directory for Prepared.Close to remove.
func replace(next, target string) error {
	const renameSwap = 0x2
	symbol, err := purego.Dlsym(purego.RTLD_DEFAULT, "renamex_np")
	if err != nil {
		return err
	}
	var swap func(string, string, uint32) int32
	purego.RegisterFunc(&swap, symbol)
	if swap(next, target, renameSwap) != 0 {
		return errors.New("无法替换应用，请检查安装目录权限")
	}
	return nil
}
