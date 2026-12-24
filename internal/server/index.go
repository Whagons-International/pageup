package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/Whagons-International/whagons-drive/internal/protocol"
	"github.com/Whagons-International/whagons-drive/internal/sitebundle"
	"golang.org/x/net/html"
)

// Index builds an initial catalog on an offline snapshot. It never reassigns
// an existing drive. The input maps device IDs to verified Firebase UIDs.
func Index(dir string, mapping io.Reader, limit int64) error {
	store, err := newFilesystemObjectStore(dir)
	if err != nil {
		return err
	}
	if _, err := store.Get(libraryKey); !errors.Is(err, os.ErrNotExist) {
		return errors.New("expected a fresh snapshot without a drive catalog")
	}
	owners := map[string]string{}
	if err := json.NewDecoder(mapping).Decode(&owners); err != nil {
		return fmt.Errorf("read device map: %w", err)
	}
	keys, err := newKeyStore(store, "keys.json", "", time.Now())
	if err != nil {
		return err
	}
	for id, uid := range owners {
		if uid == "" {
			return errors.New("missing user id")
		}
		if key, ok := keys.keys[id]; ok {
			key.Account = accountID(uid)
			keys.keys[id] = key
		}
	}
	s := Server{keys: keys, store: store, config: Config{MaxPageBytes: limit}}
	items := catalog{}
	for _, prefix := range []string{"pages", "files"} {
		entries, err := os.ReadDir(store.path(prefix))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		pageMetadata := make(map[string]bool)
		for _, e := range entries {
			id, ext, _ := strings.Cut(e.Name(), ".")
			if !protocol.IsUUIDv7(id) {
				continue
			}
			var i item
			var owner string
			if prefix == "files" {
				if ext != "json" {
					continue
				}
				m, err := s.readFileMetadata(id)
				if err != nil {
					return fmt.Errorf("file %s: %w", id, err)
				}
				if err := s.verifyFile(m); err != nil {
					return fmt.Errorf("file %s: %w", id, err)
				}
				i = s.fileItem(m)
				owner = m.OwnerKeyID
			} else {
				if ext == "json" {
					pageMetadata[id] = true
					continue
				}
				if ext != "html" && ext != "site.zip" {
					continue
				}
				kind, _, object, err := s.readPageContent(id)
				if err != nil {
					return err
				}
				if kind == pageKindSite {
					if _, err := sitebundle.Parse(object.Body, limit); err != nil {
						return fmt.Errorf("site %s: %w", id, err)
					}
				}
				m, err := readPageMetadataFromStore(store, s.pageMetadataKey(id), id)
				if errors.Is(err, os.ErrNotExist) {
					m = newPageMetadata(id, "legacy", object.LastModified)
				} else if err != nil {
					return err
				}
				i = s.pageItem(m, kind, object.Body)
				owner = m.OwnerKeyID
			}
			if uid := owners[owner]; uid != "" {
				i.Account = accountID(uid)
			}
			items[i.ID] = i
		}
		for id := range pageMetadata {
			if _, exists := items["p-"+id]; !exists {
				return fmt.Errorf("page %s has metadata but no content", id)
			}
		}
	}
	data, err := json.Marshal(items)
	if err != nil {
		return err
	}
	if len(data) > maxStoredObjectBytes {
		return errors.New("catalog too large")
	}
	if err := keys.saveLocked(); err != nil {
		return err
	}
	_, err = store.Put(libraryKey, data, true)
	return err
}

func (s *Server) verifyFile(m fileMetadata) error {
	r, err := s.openFileContent(context.Background(), m)
	if err != nil {
		return err
	}
	defer r.Close()
	h := sha256.New()
	n, err := io.Copy(h, r)
	if err != nil {
		return err
	}
	if n != m.Size || hex.EncodeToString(h.Sum(nil)) != m.SHA256 {
		return errors.New("length or digest mismatch")
	}
	return nil
}

const libraryKey = "drive/library.json"

// IDs distinguish files and pages even when legacy clients chose the same UUID.
// These fields match the initial Worker import. Folders and aliases live in D1.
type item struct {
	ID       string    `json:"id"`
	Account  string    `json:"account,omitempty"`
	Kind     string    `json:"kind"`
	Name     string    `json:"name"`
	Original string    `json:"original,omitempty"`
	Type     string    `json:"type,omitempty"`
	Size     int64     `json:"size"`
	Updated  time.Time `json:"updated"`
	Revision uint64    `json:"revision,omitempty"`
	Shared   bool      `json:"shared,omitempty"`
}

type catalog map[string]item

func (s *Server) fileItem(m fileMetadata) item {
	key, _ := s.keys.Get(m.OwnerKeyID)
	return item{ID: "f-" + m.ID, Account: key.Account, Kind: "file", Name: m.Name, Original: m.Name, Size: m.Size, Type: m.ContentType, Updated: m.UpdatedAt, Revision: m.Revision, Shared: true}
}

func (s *Server) pageItem(m pageMetadata, kind pageKind, body []byte) item {
	key, _ := s.keys.Get(m.OwnerKeyID)
	title := pageTitle(kind, body, s.config.MaxPageBytes)
	if title == "" {
		title = "Untitled page · " + m.ID[len(m.ID)-6:]
	}
	return item{ID: "p-" + m.ID, Account: key.Account, Kind: string(kind), Name: title, Original: title, Size: int64(len(body)), Type: "text/html", Updated: m.UpdatedAt, Revision: m.Revision, Shared: true}
}

func pageTitle(kind pageKind, body []byte, limit int64) string {
	if kind == pageKindSite {
		site, err := sitebundle.Parse(body, limit)
		if err != nil {
			return ""
		}
		body = site.Files["index.html"]
	}
	z := html.NewTokenizer(io.LimitReader(bytes.NewReader(body), 512<<10))
	var text strings.Builder
	tag := ""
	for {
		switch z.Next() {
		case html.ErrorToken:
			return ""
		case html.StartTagToken:
			name, _ := z.TagName()
			if tag == "" && (string(name) == "title" || string(name) == "h1") {
				tag = string(name)
			}
		case html.TextToken:
			if tag != "" && text.Len() < 1024 {
				text.Write(z.Text())
			}
		case html.EndTagToken:
			name, _ := z.TagName()
			if tag != "" && tag == string(name) {
				title := strings.Join(strings.Fields(text.String()), " ")
				if title != "" {
					r := []rune(title)
					return string(r[:min(160, len(r))])
				}
				tag = ""
				text.Reset()
			}
		}
	}
}

// Account IDs are based on verified provider subjects. Device labels never
// confer ownership. Imports explicitly map each historical signing key.
func accountID(uid string) string {
	return protocol.BodyHash([]byte("pageup-account-v1:" + uid))
}
