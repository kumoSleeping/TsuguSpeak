package main

import (
	"log"
	"os"

	"tsuguspeak/desktop/internal/client"
	"tsuguspeak/desktop/internal/hotkey"
)

func main() {
	if err := client.Run(os.Args[1:], hotkey.New()); err != nil {
		log.Fatal(err)
	}
}
