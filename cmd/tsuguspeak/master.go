package main

import (
	"errors"
	"fmt"
	"path/filepath"

	"tsuguspeak/internal/auth"
	"tsuguspeak/internal/config"
	"tsuguspeak/internal/store"
)

func masterCommand(c config.Config) error {
	args := c.Command
	if len(args) != 3 || args[0] != "master" || (args[1] != "approve" && args[1] != "set") {
		return errors.New("usage: tsuguspeak master approve <request ID or name> | master set <user ID>")
	}
	db, err := store.Open(filepath.Join(c.DataDir, "tsuguspeak.db"))
	if err != nil {
		return err
	}
	defer db.Close()
	if args[1] == "approve" {
		a, err := db.ApproveLocal(args[2])
		if err != nil {
			return err
		}
		fmt.Printf("Approved %s\n", a.ID)
	} else if err = db.SetMaster(args[2]); err != nil {
		return err
	}
	id, err := db.MasterID()
	if err != nil {
		return err
	}
	if id != "" {
		if err = auth.RemoveClaim(c.DataDir); err != nil {
			return err
		}
		fmt.Printf("Master %s\n", id)
	}
	return nil
}
