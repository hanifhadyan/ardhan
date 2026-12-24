"""Print the human notes of a GitLab MR's discussions.

Usage:
  glab api --paginate "projects/:id/merge_requests/<n>/discussions?per_page=100" > d.json
  python3 -I mr_notes.py d.json

`glab api --paginate` writes one JSON array per page back to back, so the file
is decoded as a stream of arrays. System notes are skipped. Each note prints
as: author, time, file:line (or "general"), resolved flag, thread id, body.
"""
import json
import sys


def load_pages(raw):
    dec = json.JSONDecoder()
    i, items = 0, []
    while i < len(raw):
        rest = raw[i:].lstrip()
        if not rest:
            break
        i = len(raw) - len(rest)
        obj, n = dec.raw_decode(rest)
        items += obj
        i += n
    return items


for d in load_pages(open(sys.argv[1]).read()):
    for n in d["notes"]:
        if n.get("system"):
            continue
        pos = n.get("position") or {}
        if pos:
            loc = f"{pos.get('new_path') or pos.get('old_path')}:{pos.get('new_line') or pos.get('old_line')}"
        else:
            loc = "general"
        print(f"--- [{n['author']['username']}] {n['created_at'][:16]} {loc} "
              f"resolved={n.get('resolved')} thread={d['id'][:8]}")
        print(n["body"])
