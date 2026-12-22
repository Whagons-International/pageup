package client

import "testing"

func TestActiveEndpoint(t *testing.T) {
	for origin, want := range map[string]string{
		PersonalEndpoint:                             WhagonsEndpoint,
		"HTTPS://PAGES.GABRIELMALEK.COM/":            WhagonsEndpoint,
		WhagonsEndpoint:                              WhagonsEndpoint,
		"https://pages.gabrielmalek.com.example.org": "https://pages.gabrielmalek.com.example.org",
		"http://pages.gabrielmalek.com":              "http://pages.gabrielmalek.com",
		"https://example.com/":                       "https://example.com",
	} {
		if got := ActiveEndpoint(origin); got != want {
			t.Fatalf("ActiveEndpoint(%q)=%q, want %q", origin, got, want)
		}
	}
}
