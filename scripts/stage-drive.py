#!/usr/bin/env python3
"""Prepare two offline Pageup snapshots for a single private bucket.

Run with the merged pageup-server binary. The input on stdin is a JSON object
with "team" and "personal" maps from device key IDs to approved Firebase UIDs.
No private credentials, Firebase tokens or email-based guesses are involved.
"""

import argparse
import collections
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def prepare(source, target, mapping, binary):
    if (source / "drive").exists():
        raise ValueError("expected a legacy snapshot without a drive")
    target.mkdir(mode=0o700)
    shutil.copyfile(source / "keys.json", target / "keys.json")
    for directory in ("pages", "files"):
        (target / directory).mkdir()
        if not (source / directory).exists():
            continue
        for f in (source / directory).iterdir():
            if f.name.startswith("."):
                continue
            if not f.is_file() or f.is_symlink():
                raise ValueError(f"unexpected entry in {directory}")
            # Use an immutable snapshot on the same filesystem. The indexer
            # reads these paths and only replaces the copy of keys.json.
            os.link(f, target / directory / f.name)
    subprocess.run(
        [binary, "index"],
        env={**os.environ, "PAGEUP_DATA_DIR": str(target)},
        input=json.dumps(mapping).encode(),
        check=True,
    )
    return json.loads((target / "drive/library.json").read_bytes())


def stage(team, personal, out, mapping, binary):
    if out.exists():
        raise ValueError("choose a new output directory")
    if set(mapping) != {"team", "personal"}:
        raise ValueError("provide separate team and personal device maps")
    with tempfile.TemporaryDirectory(dir=out.parent) as scratch:
        root = Path(scratch)
        primary = root / "team"
        extra = root / "personal"
        library = prepare(team, primary, mapping["team"], binary)
        imported = prepare(personal, extra, mapping["personal"], binary)
        if library.keys() & imported.keys():
            raise ValueError("item ID collision between snapshots")
        keys = json.loads((primary / "keys.json").read_bytes())
        others = json.loads((extra / "keys.json").read_bytes())
        known = {key["id"] for key in keys["keys"]}
        for key in others["keys"]:
            if key["id"] in known:
                raise ValueError("key collision between snapshots")
            # Never grant a former personal admin control over the team.
            key["role"] = "upload"
            keys["keys"].append(key)
        for directory in ("files", "pages"):
            for f in (extra / directory).iterdir():
                os.link(f, primary / directory / f.name)
        for name, group in (("team", library), ("personal", imported)):
            counts = collections.Counter(i["kind"] for i in group.values())
            unmapped = sum(not i.get("account") for i in group.values())
            print(name, dict(counts), "unassigned", unmapped)
        library.update(imported)
        data = json.dumps(library, separators=(",", ":"), ensure_ascii=False).encode()
        if len(data) > 8 << 20:
            raise ValueError("merged catalog exceeds 8 MiB")
        (primary / "drive/library.json").write_bytes(data)
        (primary / "keys.json").write_text(json.dumps(keys))
        primary.rename(out)
        print(
            "Total",
            len(library),
            "items,",
            sum(i["size"] for i in library.values()),
            "bytes",
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("team", type=Path)
    parser.add_argument("personal", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--server", default="bin/pageup-server")
    args = parser.parse_args()
    os.umask(0o077)
    stage(args.team, args.personal, args.output, json.load(sys.stdin), args.server)
