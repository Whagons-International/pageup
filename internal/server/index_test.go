package server

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	pageclient "github.com/Whagons-International/whagons-drive/internal/client"
)

func TestIndexRejectsCorruptBlob(t *testing.T) {
	env := newTestEnvironment(t, defaultMaxPageBytes)
	defer env.close()
	cli, _ := pageclient.New(env.config, "test")
	f := uploadTestFile(t, cli, "a.bin", "abc")
	m, err := env.service.readFileMetadata(f.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.service.store.Put(fileBlobKey(m.ID, m.Blob), []byte("xyz"), false); err != nil {
		t.Fatal(err)
	}
	if err := Index(env.dataDir, strings.NewReader("{}"), defaultMaxPageBytes); err == nil {
		t.Fatal("indexed a corrupt blob")
	}
}

func TestIndexOwnershipAndTitle(t *testing.T) {
	env := newTestEnvironment(t, defaultMaxPageBytes)
	defer env.close()
	client, err := pageclient.New(env.config, "test")
	if err != nil {
		t.Fatal(err)
	}
	page, err := client.Upload(context.Background(), []byte("<title>Project &amp; review</title>"))
	if err != nil {
		t.Fatal(err)
	}
	file := uploadTestFile(t, client, "notes.txt", "hello")
	if err := Index(env.dataDir, strings.NewReader(`{"`+env.config.KeyID+`":"alice"}`), defaultMaxPageBytes); err != nil {
		t.Fatal(err)
	}
	obj, err := env.service.store.Get(libraryKey)
	if err != nil {
		t.Fatal(err)
	}
	var records catalog
	if err := json.Unmarshal(obj.Body, &records); err != nil {
		t.Fatal(err)
	}
	p := records["p-"+page.ID]
	f := records["f-"+file.ID]
	if len(records) != 2 || !p.Shared || p.Account != accountID("alice") || p.Name != "Project & review" || !f.Shared || f.Name != "notes.txt" || f.Account != p.Account {
		t.Fatal("invalid import")
	}
	if err := Index(env.dataDir, strings.NewReader("{}"), defaultMaxPageBytes); err == nil {
		t.Fatal("existing catalog overwritten")
	}
}

func TestIndexRejectsMissingPage(t *testing.T) {
	env := newTestEnvironment(t, defaultMaxPageBytes)
	defer env.close()
	c, err := pageclient.New(env.config, "test")
	if err != nil {
		t.Fatal(err)
	}
	page, err := c.Upload(context.Background(), []byte("<title>One</title>"))
	if err != nil {
		t.Fatal(err)
	}
	if err := env.service.store.Delete(env.service.pageContentKey(page.ID, pageKindHTML)); err != nil {
		t.Fatal(err)
	}
	if err := Index(env.dataDir, strings.NewReader("{}"), defaultMaxPageBytes); err == nil || !strings.Contains(err.Error(), "no content") {
		t.Fatalf("expected missing page error, got %v", err)
	}
}
