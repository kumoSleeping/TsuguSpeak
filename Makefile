GO ?= go
PNPM ?= pnpm
OUT ?= bin/tsuguspeak
VERSION ?= 0.1.0
COMMIT ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo dev)
VERSION_PKG = tsuguspeak/internal/version
BUILD = CGO_ENABLED=0 $(GO) build -trimpath -ldflags="-s -w -X $(VERSION_PKG).Version=$(VERSION) -X $(VERSION_PKG).Commit=$(COMMIT)"

.PHONY: build test web fetch-livekit release
build:
	$(BUILD) -o $(OUT) ./cmd/tsuguspeak

test:
	$(GO) vet ./...
	$(GO) test -race ./...

web:
	cd web && $(PNPM) install --frozen-lockfile && $(PNPM) run check && $(PNPM) run build

fetch-livekit:
	./scripts/fetch-livekit.sh

release: web fetch-livekit
	GOOS=linux GOARCH=amd64 $(BUILD) -tags embed_livekit -o $(OUT) ./cmd/tsuguspeak
