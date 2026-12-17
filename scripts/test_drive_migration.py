"""Exercise the offline conversion with invented IDs and no external services."""

import hashlib
import io
import json
import sqlite3
import tempfile
from contextlib import redirect_stdout
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
from zipfile import ZipFile

here = Path(__file__).resolve().parent


def script(name):
    spec = spec_from_file_location(name, here / (name + ".py"))
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


export = script("export-worker").export
organizer = script("organize-drive")
statements = script("drive-sql").statements


class TestDriveMigration(TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.src = self.root / "src"
        for p in ("drive", "pages", "files"):
            (self.src / p).mkdir(parents=True)
        (self.src / "keys.json").write_text('{"keys":[]}')
        self.file = "019baaa1-1111-7777-8888-999999999991"
        self.site = "019baaa1-1111-7777-8888-999999999992"
        self.old = "pages.original.example"
        self.new = "pages.new.example"
        self.payload = b"abcxyz"
        self.link = f"https://{self.old}/f/{self.file}/name.txt"
        self.items = {}
        for key, kind, name in [
            ("f-" + self.file, "file", "Sarah's notes.txt"),
            ("p-" + self.site, "site", "Draft"),
        ]:
            self.items[key] = {
                "id": key,
                "kind": kind,
                "name": name,
                "original": name,
                "updated": "2026-01-14T20:05:41Z",
                "size": len(self.payload),
                "account": "a",
                "shared": True,
            }
        (self.src / "drive/library.json").write_text(json.dumps(self.items))
        meta = {
            "id": self.file,
            "owner_key_id": "device",
            "size": len(self.payload),
            "blob": "v1",
            "chunk_bytes": 3,
            "sha256": hashlib.sha256(self.payload).hexdigest(),
        }
        (self.src / f"files/{self.file}.json").write_text(json.dumps(meta))
        for n, body in enumerate([self.payload[:3], self.payload[3:]]):
            (self.src / f"files/{self.file}.v1.{n}.blob").write_bytes(body)
        self.site_path = self.src / f"pages/{self.site}.site.zip"
        with ZipFile(self.site_path, "w") as z:
            z.writestr("index.html", f'<a href="{self.link}">Open</a>')
            z.writestr(
                "nested/page.html",
                self.link.replace("://", "://sub.") + " " + self.old + "/abbreviated…",
            )

    def run_export(self, dest):
        out = self.root / dest
        with redirect_stdout(io.StringIO()):
            export(self.src, out, self.old, self.new)
        return json.loads((out / "records.json").read_bytes())

    def test_export_preserves_ids_and_source_data(self):
        before = self.site_path.read_bytes()
        output = self.run_export("first")
        self.assertEqual(self.run_export("second"), output)
        self.assertEqual(before, self.site_path.read_bytes())
        self.assertEqual(output["references"], {"f-" + self.file: ["p-" + self.site]})
        a, b = [output["items"][k] for k in self.items]
        self.assertEqual((self.root / "first" / a["blob"]).read_bytes(), self.payload)
        with (
            ZipFile(self.root / "first" / b["blob"]) as z,
            ZipFile(self.site_path) as source,
        ):
            self.assertEqual(
                z.read("index.html"),
                source.read("index.html").replace(self.old.encode(), self.new.encode()),
            )
            self.assertEqual(
                z.read("nested/page.html"), source.read("nested/page.html")
            )

    def test_corrupt_chunk_and_missing_link_leave_no_export(self):
        chunk = self.src / f"files/{self.file}.v1.1.blob"
        chunk.write_bytes(b"bad")
        with self.assertRaisesRegex(ValueError, "integrity"):
            self.run_export("bad")
        self.assertFalse((self.root / "bad").exists())
        chunk.write_bytes(b"xyz")
        with ZipFile(self.site_path, "w") as z:
            z.writestr("index.html", self.link.replace(self.file, self.site))
        with self.assertRaisesRegex(ValueError, "unresolved"):
            self.run_export("bad")
        self.assertFalse((self.root / "bad").exists())

    def test_only_approved_account_is_organized_and_imported(self):
        data = self.run_export("first")
        data["items"]["f-other"] = {
            **data["items"]["f-" + self.file],
            "id": "f-other",
            "name": "unrelated",
            "account": "b",
        }

        def vote(labels, token):
            self.assertEqual(len(labels), 2)
            self.assertNotIn("unrelated", str(labels))
            return [
                ("none", 0.5) if "notes" in label else ("nca", 0.95)
                for label, _ in labels
            ]

        with (
            patch.object(organizer, "ask", side_effect=vote),
            redirect_stdout(io.StringIO()),
        ):
            organizer.organize(data, "a", self.root / "choices.json", "unused")
        self.assertNotIn("parent", data["items"]["f-other"])
        with self.assertRaisesRegex(ValueError, "unapproved"):
            list(statements(data, {"a": "account@example.org"}))
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript((here.parent / "worker/schema.sql").read_text())
        for query in statements(
            data, {"a": "account@example.org", "b": "other@example.org"}
        ):
            db.execute(query)
        self.assertEqual(
            db.execute(
                "SELECT file.name, project.name FROM items file JOIN items folder ON folder.id=file.parent JOIN items project ON project.id=folder.parent WHERE file.id=?",
                ("f-" + self.file,),
            ).fetchone(),
            ("Sarah's notes.txt", "NCA"),
        )
        self.assertEqual(
            db.execute(
                "SELECT COUNT(*) FROM items WHERE account='b' AND parent=''"
            ).fetchone()[0],
            1,
        )
        self.assertEqual(
            organizer.clean("Notes a@example.net https://example.net/secret token=abc"),
            "Notes",
        )
