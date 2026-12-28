GO ?= go
PNPM ?= pnpm
OUT ?= bin/tsuguspeak
BUILD = CGO_ENABLED=0 $(GO) build -trimpath -ldflags="-s -w"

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
