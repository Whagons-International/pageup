#!/usr/bin/env python3
"""Convert a validated, offline Pageup catalog to immutable Worker objects.

Only the objects/ subdirectory belongs in R2. Keep records.json private for
the D1 import. All writes go into a fresh directory beside the snapshot.
"""

import argparse
import collections
import hashlib
import json
import os
import re
import shutil
import tempfile
from pathlib import Path
from zipfile import ZipFile, ZipInfo


def combined(root, meta, output):
    stem = meta["id"] + "." + meta["blob"]
    step = meta.get("chunk_bytes", 0)
    if not step:
        os.link(root / (stem + ".blob"), output)
        return
    count = max(1, (meta["size"] + step - 1) // step)
    with output.open("xb") as sink:
        for i in range(count):
            with (root / f"{stem}.{i}.blob").open("rb") as source:
                shutil.copyfileobj(source, sink, 1 << 20)


def export(source, out, old, new):
    if out.exists():
        raise ValueError("output already exists")
    library = json.loads((source / "drive/library.json").read_bytes())
    pattern = re.compile(
        rb"(?<![a-zA-Z0-9.-])"
        + re.escape(old.encode())
        + rb"(?=/(f/)?([a-f0-9-]{36})(?![a-zA-Z0-9-]))",
        re.IGNORECASE,
    )
    links = collections.defaultdict(set)
    replaced = 0

    def fix(m):
        nonlocal replaced
        ref = ("f-" if m[1] else "p-") + m[2].decode().lower()
        if ref not in library:
            raise ValueError("unresolved internal link")
        links[ref].add(key)
        replaced += 1
        return new.encode()

    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        root = Path(tmp)
        objects = root / "objects"
        objects.mkdir(mode=0o700)
        for key, item in library.items():
            uid = key[2:]
            row = objects / key
            row.mkdir(mode=0o700)
            pending = row / "pending"
            if item["kind"] == "file":
                meta = json.loads((source / f"files/{uid}.json").read_bytes())
                combined(source / "files", meta, pending)
            else:
                path = source / f"pages/{uid}.json"
                meta = (
                    json.loads(path.read_bytes())
                    if path.exists()
                    else {"owner_key_id": "legacy"}
                )
                if item["kind"] == "site":
                    with ZipFile(source / f"pages/{uid}.site.zip") as z:
                        entries = [
                            (n, pattern.sub(fix, z.read(n))) for n in z.namelist()
                        ]
                    with ZipFile(pending, mode="x") as z:
                        for name, data in entries:
                            z.writestr(ZipInfo(name), data)
                else:
                    pending.write_bytes(
                        pattern.sub(fix, (source / f"pages/{uid}.html").read_bytes())
                    )
            with pending.open("rb") as body:
                sha = hashlib.file_digest(body, "sha256").hexdigest()
            if item["kind"] == "file" and (
                sha != meta["sha256"] or item["size"] != pending.stat().st_size
            ):
                raise ValueError(f"file integrity error {key}")
            pending.rename(row / sha)
            item.update(
                owner=meta["owner_key_id"],
                sha=sha,
                blob=f"objects/{key}/{sha}",
                size=(row / sha).stat().st_size,
            )
        records = {
            "keys": json.loads((source / "keys.json").read_bytes())["keys"],
            "items": library,
            "references": {k: sorted(v) for k, v in links.items()},
        }
        (root / "records.json").write_text(json.dumps(records, separators=(",", ":")))
        root.rename(out)
    print(
        "Objects",
        len(library),
        "bytes",
        sum(i["size"] for i in library.values()),
        "links rewritten",
        replaced,
    )
    print(
        "Library sizes",
        sorted(
            collections.Counter(i.get("account") for i in library.values()).values()
        ),
    )


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--old", required=True)
    parser.add_argument("--new", required=True)
    args = parser.parse_args()
    export(args.source, args.output, args.old, args.new)
