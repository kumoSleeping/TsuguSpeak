package main

import (
	"fmt"
	"log"
	"os"

	"tsuguspeak/desktop/internal/client"
	"tsuguspeak/desktop/internal/hotkey"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "--version" {
		fmt.Println("tsuguspeak-desktop", client.Version)
		return
	}
	if err := client.Run(os.Args[1:], hotkey.New()); err != nil {
		log.Fatal(err)
	}
}
