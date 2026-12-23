-- One row per signed-in person. Provision from the verified Firebase subject.
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, public_key TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('admin','upload')), account TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY, account TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK(kind IN ('file','folder','html','site')),
  name TEXT NOT NULL, original TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0, updated TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
  parent TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '', alias TEXT NOT NULL DEFAULT '',
  star INTEGER NOT NULL DEFAULT 0, shared INTEGER NOT NULL DEFAULT 0, trashed INTEGER NOT NULL DEFAULT 0,
  blob TEXT NOT NULL DEFAULT '', sha TEXT NOT NULL DEFAULT '',
  thumb INTEGER NOT NULL DEFAULT 0,
  CHECK(alias='' OR (kind IN ('html','site') AND shared=1 AND trashed=0)),
  CHECK(kind!='folder' OR shared=0)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_alias ON items(alias) WHERE alias!='';
CREATE INDEX IF NOT EXISTS account_items ON items(account,updated);
CREATE INDEX IF NOT EXISTS contents ON items(parent,trashed);
CREATE TABLE IF NOT EXISTS domains(label TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id), credential TEXT NOT NULL,
  created TEXT NOT NULL, counter INTEGER NOT NULL, last_used TEXT
);
CREATE INDEX IF NOT EXISTS credentials ON passkeys(account);
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, account TEXT NOT NULL, data TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL, expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS expiry ON tokens(expires);
CREATE TABLE IF NOT EXISTS pairing (
  id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, public_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', email TEXT NOT NULL DEFAULT '', expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pairing_expiry ON pairing(expires);
CREATE TABLE IF NOT EXISTS shares (
  item TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  recipient TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('viewer','editor')),
  granted_by TEXT NOT NULL REFERENCES accounts(id),
  created TEXT NOT NULL,
  PRIMARY KEY (item, recipient)
);
CREATE INDEX IF NOT EXISTS shares_recipient ON shares(recipient);
CREATE TRIGGER IF NOT EXISTS insert_parent BEFORE INSERT ON items
WHEN NEW.parent!='' AND NOT EXISTS (
  SELECT 1 FROM items WHERE id=NEW.parent AND kind='folder' AND account=NEW.account AND trashed=0
) BEGIN SELECT RAISE(ABORT,'invalid folder'); END;
CREATE TRIGGER IF NOT EXISTS update_parent BEFORE UPDATE OF parent,trashed ON items
WHEN NEW.parent!='' AND NEW.trashed=0 BEGIN
  SELECT RAISE(ABORT,'invalid folder') WHERE NOT EXISTS (
    SELECT 1 FROM items WHERE id=NEW.parent AND kind='folder' AND account=NEW.account AND trashed=0
  );
  SELECT RAISE(ABORT,'folder loop') WHERE NEW.kind='folder' AND NEW.id IN (
    WITH RECURSIVE chain(id) AS (SELECT NEW.parent UNION SELECT i.parent FROM items i JOIN chain c ON c.id=i.id WHERE i.parent!='')
    SELECT id FROM chain
  );
END;
CREATE TRIGGER IF NOT EXISTS empty_folder BEFORE UPDATE OF trashed ON items
WHEN NEW.trashed=1 AND NEW.kind='folder' AND EXISTS (SELECT 1 FROM items WHERE parent=NEW.id AND trashed=0)
BEGIN SELECT RAISE(ABORT,'folder has contents'); END;
