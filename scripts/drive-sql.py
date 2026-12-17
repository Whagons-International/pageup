#!/usr/bin/env python3
"""Write deterministic, insert-only D1 statements from an organized export.

Run once for a fresh D1 database. Treat stdout as private. The accounts file
maps hashed account IDs to verified email addresses. Never include raw tokens.
"""

import argparse
import json
import sqlite3
from pathlib import Path


def grouped(rows, n):
    for offset in range(0, len(rows), n):
        yield rows[offset : offset + n]


def statements(records, accounts):
    quote_db = sqlite3.connect(":memory:")

    def emit(table, cols, rows):
        columns = cols.split()
        for group in grouped(rows, 45):
            values = []
            for row in group:
                vals = []
                for k in columns:
                    v = row.get(
                        k,
                        0
                        if k in ("size", "revision", "star", "shared", "trashed")
                        else "",
                    )
                    if isinstance(v, str) and "\0" in v:
                        raise ValueError("NUL in field")
                    vals.append(quote_db.execute("SELECT quote(?)", (v,)).fetchone()[0])
                values.append("(" + ",".join(vals) + ")")
            yield (
                "INSERT INTO "
                + table
                + " ("
                + ",".join(columns)
                + ") VALUES "
                + ",".join(values)
                + ";"
            )

    yield from emit(
        "accounts", "id email", [{"id": k, "email": v} for k, v in accounts.items()]
    )
    yield from emit(
        "devices", "id name public_key role account created_at", records["keys"]
    )
    items = records["items"]

    def depth(i):
        n = 0
        while i.get("parent"):
            if n >= 100:
                raise ValueError("invalid folder tree")
            i = items[i["parent"]]
            n += 1
        return n

    for row in items.values():
        if row.get("account") and row["account"] not in accounts:
            raise ValueError("unapproved account")
    yield from emit(
        "items",
        "id account owner kind name original type size updated revision parent color alias star shared trashed blob sha",
        sorted(
            items.values(), key=lambda i: (i["kind"] != "folder", depth(i), i["id"])
        ),
    )
    quote_db.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("organized", type=Path)
    parser.add_argument("accounts", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    blocks = list(
        statements(
            json.loads(args.organized.read_bytes()),
            json.loads(args.accounts.read_bytes()),
        )
    )
    db = sqlite3.connect(":memory:")
    db.executescript(
        (Path(__file__).absolute().parent.parent / "worker/schema.sql").read_text()
    )
    for sql in blocks:
        if len(sql.encode()) >= 90000:
            raise ValueError("oversized statement")
        db.execute(sql)
    print(json.dumps(blocks) if args.json else "\n".join(blocks))
