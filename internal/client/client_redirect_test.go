package client

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestSignedRequestDoesNotFollowCrossOriginRedirect(t *testing.T) {
	var reached atomic.Bool
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		reached.Store(true)
	}))
	defer other.Close()

	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
	}))
	defer origin.Close()

	config, err := GenerateConfig(origin.URL, "test")
	if err != nil {
		t.Fatal(err)
	}
	pageup, err := New(config, "test")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pageup.WhoAmI(context.Background()); err == nil {
		t.Fatal("expected the redirect to fail")
	}
	if reached.Load() {
		t.Fatal("a signed request reached another origin")
	}
}
