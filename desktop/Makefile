GO ?= go
OUT ?= bin
APP := $(OUT)/TsuguSpeak.app/Contents
BUILD = CGO_ENABLED=0 $(GO) build -trimpath
CMD := ./cmd/tsuguspeak-desktop

.PHONY: build test release linux windows macos
build:
	$(BUILD) -ldflags="-s -w" -o $(OUT)/ $(CMD)
test:
	$(GO) vet ./...
	$(GO) test -race ./...
release: linux windows macos
linux:
	GOOS=linux GOARCH=amd64 $(BUILD) -ldflags="-s -w" -o $(OUT)/tsuguspeak-desktop $(CMD)
windows:
	GOOS=windows GOARCH=amd64 $(BUILD) -ldflags="-s -w -H=windowsgui" -o $(OUT)/TsuguSpeak.exe $(CMD)
macos:
	mkdir -p $(APP)/MacOS
	cp cmd/tsuguspeak-desktop/Info.plist $(APP)/Info.plist
	GOOS=darwin GOARCH=arm64 $(BUILD) -ldflags="-s -w" -o $(APP)/MacOS/TsuguSpeak $(CMD)
