package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Whagons-International/whagons-drive/internal/client"
)

func TestPublishingProfiles(t *testing.T) {
	dir := t.TempDir()
	for _, key := range []string{"HOME", "APPDATA", "XDG_CONFIG_HOME"} {
		t.Setenv(key, dir)
	}
	for _, key := range []string{"PAGEUP_CONFIG", "PAGEUP_ENDPOINT", "PAGEUP_PRIVATE_KEY", "PAGEUP_DEVICE_NAME"} {
		t.Setenv(key, "")
	}
	root, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	writeCredential := func(path, endpoint string) client.Config {
		t.Helper()
		config, err := client.GenerateConfig(endpoint, "test device")
		if err != nil {
			t.Fatal(err)
		}
		if err := client.SaveConfig(path, config, true); err != nil {
			t.Fatal(err)
		}
		return config
	}
	plain := filepath.Join(root, "pageup", "config.json")
	alias := filepath.Join(root, "pageup-whagons", "config.json")
	personal := writeCredential(plain, client.PersonalEndpoint)
	whagons := writeCredential(alias, client.WhagonsEndpoint)
	assertSelection := func(executable, target, keyID string, args ...string) {
		t.Helper()
		command, _, err := parseInvocation(executable, args)
		if err != nil {
			t.Fatal(err)
		}
		config, err := command.loadConfig(target)
		if err != nil {
			t.Fatal(err)
		}
		if config.KeyID != keyID {
			t.Fatal("selected the wrong credential")
		}
	}
	const pageID = "019c1234-1234-7123-8123-123456789abc"
	whagonsURL := client.WhagonsEndpoint + "/" + pageID
	assertSelection("pageup", "", personal.KeyID)
	assertSelection("pageup-whagons.exe", "", whagons.KeyID)
	assertSelection("pageup-whagons", "", personal.KeyID, "--profile", "personal")
	assertSelection("pageup", "", whagons.KeyID, "--profile=whagons")
	assertSelection("pageup", whagonsURL, personal.KeyID)
	assertSelection("pageup-whagons", client.PersonalEndpoint+"/"+pageID, whagons.KeyID)

	if err := client.SetDefaultProfile("whagons"); err != nil {
		t.Fatal(err)
	}
	assertSelection("pageup", pageID, whagons.KeyID)
	t.Setenv("PAGEUP_CONFIG", plain)
	assertSelection("pageup", whagonsURL, personal.KeyID)
	assertSelection("pageup-whagons", "", personal.KeyID)
	t.Setenv("PAGEUP_ENDPOINT", "https://example.com")
	t.Setenv("PAGEUP_PRIVATE_KEY", personal.PrivateKey)
	assertSelection("pageup", "", whagons.KeyID, "--profile", "whagons")

	command, _, err := parseInvocation("pageup", []string{"--profile", "personal"})
	if err != nil {
		t.Fatal(err)
	}
	if err := command.runUpdate([]string{"https://other.example/" + pageID, "unused.html"}); err == nil || !strings.Contains(err.Error(), "must belong to") {
		t.Fatal("expected update to reject a conflicting target before sending a request")
	}
	if _, _, err := parseInvocation("pageup", []string{"--profile=unknown"}); err == nil {
		t.Fatal("accepted an unknown profile")
	}
	if _, _, _, err := command.setupConfig(command.profile, client.WhagonsEndpoint); err == nil {
		t.Fatal("accepted an endpoint that conflicts with a named profile")
	}

	// A Mac may already use Whagons credentials under both executable names.
	macWhagons := writeCredential(plain, client.WhagonsEndpoint)
	t.Setenv("PAGEUP_CONFIG", "")
	t.Setenv("PAGEUP_ENDPOINT", "")
	t.Setenv("PAGEUP_PRIVATE_KEY", "")
	if err := client.SetDefaultProfile("auto"); err != nil {
		t.Fatal(err)
	}
	assertSelection("pageup", whagonsURL, macWhagons.KeyID)
	if _, err := command.loadConfig(""); err == nil {
		t.Fatal("selected Whagons credentials for personal")
	}
	_, path, endpoint, err := command.setupConfig(command.profile, "")
	if err != nil || endpoint != client.PersonalEndpoint || path == plain {
		t.Fatalf("expected a separate personal setup path, got %q, %q, %v", path, endpoint, err)
	}
	writeCredential(path, client.PersonalEndpoint)
	assertSelection("pageup", "", macWhagons.KeyID)
	writeCredential(path, client.WhagonsEndpoint)
	if _, err := command.loadConfig(""); err == nil {
		t.Fatal("accepted a named credential with the wrong saved endpoint")
	}
}
