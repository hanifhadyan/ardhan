#!/usr/bin/env python3
"""Build ONE self-contained HTML page from an Ardhan proof manifest.

Every PNG is inlined as a base64 data: URI and every .json medium as <pre>, one
section per flow, each case with its pass/fail/not-run status. This is the
artifact the user's standing rule asks for at the end of every real test.

  python3 proof-artifact.py <RUN> <out.html> [title] [--manifest FILE]

The manifest defaults to ~/.ardhan/proof/<RUN>/manifest.json; pass --manifest
when it was written elsewhere (for example the scratch dir given to
`ardhan proof-report --manifest`). Media paths stay relative to the proof folder.

Write <out.html> outside hidden folders (for example ~/<ticket>-screens/):
snap Firefox cannot open files under ~/.hermes or ~/.ardhan.
"""
import base64, html, json, os, sys

args = sys.argv[1:]
manifest = None
if "--manifest" in args:
    i = args.index("--manifest")
    manifest = os.path.expanduser(args[i + 1])
    del args[i:i + 2]
run, out = args[0], os.path.expanduser(args[1])
title = args[2] if len(args) > 2 else f"{run} real test"
P = os.path.expanduser(f"~/.ardhan/proof/{run}")
manifest = manifest or os.path.join(P, "manifest.json")
if not os.path.exists(manifest):
    sys.exit(f"no manifest at {manifest}: pass --manifest FILE (the one given to proof-report)")
m = json.load(open(manifest))
esc = html.escape
o = ["<!doctype html><meta charset=utf-8><title>%s</title>" % esc(title),
     "<style>body{font:14px sans-serif;max-width:1240px;margin:auto;padding:20px}"
     ".pass{color:#080}.fail{color:#c00}.not-run{color:#a60}img{max-width:100%;border:1px solid #ccc}"
     "pre{background:#f4f4f4;padding:8px;overflow:auto;max-height:300px}"
     "section{border-top:1px solid #ddd;padding:8px 0}</style>",
     "<h1>%s</h1>" % esc(title)]
imgs = 0
for f in m["flows"]:
    o.append("<h2>%s</h2>" % esc(f["name"]))
    for c in f["cases"]:
        o.append(f"<section><b class='{c['status']}'>{c['status'].upper()}</b> <b>{esc(c['criterion'])}</b>"
                 f"<br>Input: {esc(c.get('input',''))}<br>Expected: {esc(c.get('expected',''))}"
                 f"<br>Actual: {esc(c.get('actual',''))}"
                 + (f"<br>Reason: {esc(c['reason'])}" if c.get("reason") else ""))
        for x in c.get("media", []):
            p = os.path.join(P, x["path"])
            o.append("<p>%s</p>" % esc(x.get("caption", "")))
            if p.endswith(".png"):
                o.append("<img src='data:image/png;base64,%s'>" % base64.b64encode(open(p, "rb").read()).decode())
                imgs += 1
            else:
                o.append("<pre>%s</pre>" % esc(open(p).read()))
        o.append("</section>")
os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
open(out, "w").write("\n".join(o))
print(f"{out}: {imgs} images embedded")
