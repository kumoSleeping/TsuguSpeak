GO ?= go
OUT ?= bin
VERSION ?= $(shell git describe --tags --exact-match --match 'v[0-9]*' 2>/dev/null || echo dev)
FLAGS := -s -w -X tsuguspeak/desktop/internal/client.Version=$(VERSION)
BUNDLE_VERSION := $(firstword $(subst -, ,$(patsubst v%,%,$(filter v%,$(VERSION)))) 0.0.0)
APP := $(OUT)/TsuguSpeak.app/Contents
BUILD = CGO_ENABLED=0 $(GO) build -trimpath
CMD := ./cmd/tsuguspeak-desktop

.PHONY: build test release linux windows macos icons
build:
	$(BUILD) -ldflags="$(FLAGS)" -o $(OUT)/ $(CMD)
icons:
	CGO_ENABLED=0 $(GO) run ./internal/icons
test:
	$(GO) vet ./...
	$(GO) test -race ./...
release: linux windows macos
linux:
	GOOS=linux GOARCH=amd64 $(BUILD) -ldflags="$(FLAGS)" -o $(OUT)/tsuguspeak-desktop $(CMD)
windows:
	GOOS=windows GOARCH=amd64 $(BUILD) -ldflags="$(FLAGS) -H=windowsgui" -o $(OUT)/TsuguSpeak.exe $(CMD)
macos:
	mkdir -p $(APP)/MacOS $(APP)/Resources
	install -m 644 $(CMD)/icon.icns $(APP)/Resources/icon.icns
	sed 's/@VERSION@/$(BUNDLE_VERSION)/g' cmd/tsuguspeak-desktop/Info.plist > $(APP)/Info.plist
	GOOS=darwin GOARCH=arm64 $(BUILD) -ldflags="$(FLAGS)" -o $(APP)/MacOS/TsuguSpeak $(CMD)
