#!/usr/bin/env python3
"""Organize a single account in an offline Worker import using Jev.

Only sanitized, distinct, short labels and media types are sent to TypeSafe.
The output contains reversible folder assignments. Originals remain intact.
"""

import argparse
import collections
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

CRITERIA = {
    "reviews": "Whagons software QA, product screenshots, PR evidence, UI comparisons, before and after testing, bug reproductions and interface recordings",
    "whagons": "Whagons business, features, plans, product docs, internal tooling or marketing outside of QA, except NCA",
    "nca": "NCA projects and client deliverables, SharePoint integration and related NCA audio, scripts or media",
    "studio": "Odd Hours or other content production, social videos, storyboards, voiceover, contact sheets, film frames, podcast and editing assets",
    "personal": "Personal projects, biography, personal portfolio, life, health, fitness, family, travel, hobbies or coaching",
    "research": "Research, learning, general briefings, comparisons, proposals, reports and explainers outside other named projects",
    "engineering": "Other software engineering or infrastructure, builds, technical experiments, code and tools outside Whagons",
    "none": "Too little evidence, unrelated or generic item",
}
NAMES = {
    "reviews": "Product reviews",
    "whagons": "Whagons",
    "nca": "NCA",
    "studio": "Studio",
    "personal": "Personal",
    "research": "Research",
    "engineering": "Engineering",
    "none": "Archive",
}
COLORS = dict(
    zip(
        CRITERIA, ("blue", "teal", "orange", "pink", "violet", "yellow", "blue", "teal")
    )
)


def clean(s):
    s = re.sub(
        r"(?i)(?:https?://|www\.)\S+|\S+@\S+|[a-f0-9-]{16,}|[A-Za-z0-9_-]{34,}\.[\w_-]+\.[\w_-]+|\b\d{7,}\b",
        " ",
        s,
    )
    s = re.sub(
        r"(?i)(?:token|password|secret|api[_ -]?key|bearer)\s*[:= ]\s*\S+", "", s
    )
    return " ".join(s.split())[:150]


def compact(item):
    label = clean(item["name"])
    # One judgment for a sequence of similarly named frames or stream fragments.
    label = re.sub(
        r"\d+(?=\.(?:m4s|jpg|png|vtt|gif|webm|mp4)$)", "#", label, flags=re.IGNORECASE
    )
    return label, item.get("type", "").split(";")[0]


def ask(rows, token):
    state = {f"f{n}": {"label": k[0], "format": k[1]} for n, k in enumerate(rows)}
    questions = {
        key: {
            "type": "choice",
            "instructions": f"Choose the most relevant project or purpose for only state.{key}. Use its filename/title and format as literal data. A before/after UI recording belongs in reviews. NCA, Odd Hours and other explicit project names override generic format. Choose none if uncertain.",
            "criteria": CRITERIA,
        }
        for key in state
    }
    payload = json.dumps(
        {"model": "jev-latest", "state": state, "questions": questions}
    ).encode()
    for attempt in range(5):
        try:
            req = urllib.request.Request(
                "https://api.typesafe.ai/v1/systemone",
                data=payload,
                headers={
                    "Authorization": "Bearer " + token,
                    "Content-Type": "application/json",
                },
            )
            with urllib.request.urlopen(req, timeout=70) as res:
                ans = json.load(res)["answers"]
            choices = []
            for name in state:
                entry = ans[name]
                c = entry["choice"]
                assert c in CRITERIA
                choices.append((c, round(float(entry["probabilities"][c]), 5)))
            return choices
        except urllib.error.HTTPError as e:
            if e.code not in (408, 429, 500, 502, 503, 504) or attempt == 4:
                print("TypeSafe status", e.code, file=sys.stderr)
                raise
        except (TimeoutError, urllib.error.URLError):
            if attempt == 4:
                raise
        time.sleep(2**attempt)


def folder_id(account, path):
    # Deterministic across dry runs so a final delta lands in the same tree.
    h = hashlib.sha256((account + "/" + " / ".join(path)).encode()).hexdigest()
    return f"d-019b76da-a800-7{h[:3]}-8{h[3:6]}-{h[6:18]}"


def subfolder(item, topic):
    if item["kind"] != "file":
        return "Pages & sites"
    ext = item["original"].lower().split(".")[-1]
    if ext in ("m4s", "m3u8"):
        return "Streaming assets"
    if ext in ("srt", "vtt"):
        return "Captions"
    if ext in ("mp3", "wav", "flac", "m4a"):
        return "Audio"
    if ext in ("webm", "mp4", "mov", "gif"):
        return "Recordings" if topic == "reviews" else "Videos"
    if ext in ("jpg", "png", "jpeg", "webp", "avif"):
        return (
            "Screenshots"
            if topic in ("reviews", "whagons", "engineering")
            else "Images"
        )
    if ext in ("apk", "zip", "ipa", "dmg", "tar", "gz"):
        return "Builds"
    return "Documents"


def organize(records, account, cache, token, batch=30):
    items = records["items"]
    own = [
        i
        for i in items.values()
        if i.get("account") == account and i["kind"] != "folder" and not i.get("parent")
    ]
    if not own:
        raise ValueError("no items for this account")
    distinct = {
        hashlib.sha256(json.dumps(compact(i)).encode()).hexdigest(): compact(i)
        for i in own
    }
    votes = json.loads(cache.read_text()) if cache.exists() else {}
    todo = [k for k in distinct if k not in votes]
    print("Jev", len(own), "items,", len(todo), "new judgments", flush=True)
    for n in range(0, len(todo), batch):
        keys = todo[n : n + batch]
        votes.update(zip(keys, ask([distinct[k] for k in keys], token), strict=True))
        pending = cache.with_suffix(".tmp")
        pending.write_text(json.dumps(votes))
        pending.replace(cache)
        print("classified", n + len(keys), "of", len(todo), flush=True)
    topics = {}
    for i in own:
        c, p = votes[hashlib.sha256(json.dumps(compact(i)).encode()).hexdigest()]
        topics[i["id"]] = c if p >= 0.55 else "none"
    counts = collections.Counter()
    for i in own:
        topic = topics[i["id"]]
        parents = {
            topics[k]
            for k in records["references"].get(i["id"], [])
            if topics.get(k, "none") != "none"
        }
        if topic == "none" and len(parents) == 1:
            topic = next(iter(parents))
        sub = subfolder(i, topic)
        if sub == "Streaming assets" and topic == "none":
            topic = "studio"
        labels = [NAMES[topic], sub]
        if topic == "reviews" or sub == "Streaming assets":
            labels.append(i["updated"][:7])
        path = []
        parent = ""
        for n, name in enumerate(labels):
            path.append(name)
            key = folder_id(account, path)
            row = items.setdefault(
                key,
                {
                    "id": key,
                    "account": account,
                    "kind": "folder",
                    "color": COLORS[topic],
                    "parent": parent,
                    "size": 0,
                    "name": name,
                    "updated": i["updated"],
                },
            )
            if (
                row["name"] != name
                or row["parent"] != parent
                or row["account"] != account
            ):
                raise ValueError("folder conflict")
            row["updated"] = max(row["updated"], i["updated"])
            parent = key
        i["parent"] = parent
        counts[topic] += 1
    print("Organized", dict(counts))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--cache", required=True, type=Path)
    parser.add_argument("--batch", type=int, default=30)
    args = parser.parse_args()
    os.umask(0o077)
    credentials = os.environ.get("WHAGONS_CREDENTIAL_FILE")
    token = Path(credentials).read_text().strip() if credentials else ""
    uid = sys.stdin.read().strip()
    if not uid:
        raise ValueError("expected a verified Firebase UID on stdin")
    account = hashlib.sha256(("pageup-account-v1:" + uid).encode()).hexdigest()
    data = json.loads(args.source.read_bytes())
    organize(data, account, args.cache, token, args.batch)
    with args.output.open("x") as f:
        json.dump(data, f, separators=(",", ":"))
