package store_test

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"testing"
	"testing/synctest"
	"time"

	"tsuguspeak/internal/fault"
	"tsuguspeak/internal/store"
)

func TestQueueCapacityAndExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var first store.Application
		submit := func(n int) (store.Application, error) {
			name := fmt.Sprintf("app-%d", n)
			proof := sha256.Sum256([]byte(name))
			a, _, err := db.Request(name, fmt.Sprintf("192.0.2.%d", n), "browser", proof[:])
			return a, err
		}
		for i := range 50 {
			a, err := submit(i)
			if err != nil {
				t.Fatal(err)
			}
			if i == 0 {
				first = a
			}
		}
		if _, err = submit(50); !errors.Is(err, fault.QueueFull) {
			t.Fatalf("51st request: %v", err)
		}
		<-time.After(30 * time.Minute)
		q, err := db.Requests()
		if err != nil || len(q.Requests) != 0 {
			t.Fatal("expired requests still pending")
		}
		proof := sha256.Sum256([]byte("app-0"))
		if status, _, err := db.Poll(first.ID, proof[:], store.Session{}); err != nil || status != store.Expired {
			t.Fatalf("after expiry: %v %v", status, err)
		}
		if _, err = submit(50); err != nil {
			t.Fatalf("expired requests still count: %v", err)
		}
	})
}
