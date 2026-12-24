"""Swap local proof image paths in mr-section.md for uploaded GitLab URLs.

Usage: apply-uploads.py <RUN>
Reads ~/.ardhan/proof/<RUN>/uploads.json ({<path relative to proof root>: <upload url>}),
keeps a mr-section.md.local copy, replaces each path line (asserts it is present),
and prints how many local paths are left (must be 0 before ship-preview).
Re-run after every `ardhan proof-report`, which rewrites the local paths.
"""
import json, os, sys

p = os.path.expanduser(f"~/.ardhan/proof/{sys.argv[1]}")
m = json.load(open(f"{p}/uploads.json"))
s = open(f"{p}/mr-section.md").read()
open(f"{p}/mr-section.md.local", "w").write(s)
for rel, url in m.items():
    key = "\n" + rel + "\n"
    assert s.count(key) >= 1, f"not in mr-section.md: {rel} (re-run proof-report or upload it)"
    s = s.replace(key, "\n" + url + "\n")
open(f"{p}/mr-section.md", "w").write(s)
left = sum(1 for l in s.splitlines() if l.endswith((".png", ".gif", ".mp4", ".webm")) and not l.startswith(("/uploads/", "https://")))
print("swapped", len(m), "| local paths left:", s.count("/home/"), "| media paths left:", left)
