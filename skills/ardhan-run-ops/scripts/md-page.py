#!/usr/bin/env python3
"""Render an MR body (markdown) as a self-contained forge-like HTML page for the user to look at.

Usage: md-page.py <body.md> <out.html> <title> <yellow note> [<html block shown above the body, e.g. a red issues box>]
Handles headings, bullets, task-list checkboxes, tables, inline code, bold, links, images and <!-- markers -->.
No dependencies and nothing sent anywhere (do not use `gh api markdown`: it uploads the body).
"""
import html, re, sys

def inline(s):
    s = html.escape(s)
    s = re.sub(r'`([^`]+)`', r'<code>\1</code>', s)
    s = re.sub(r'\*\*([^*]+)\*\*', r'<b>\1</b>', s)
    s = re.sub(r'!\[([^\]]*)\]\(([^)]+)\)', r'<img alt="\1" src="\2">', s)
    s = re.sub(r'\[([^\]]+)\]\(([^)]+)\)', r'<a href="\2">\1</a>', s)
    return s

def render(md):
    out, lst, tbl = [], False, False
    for line in md.splitlines():
        if line.startswith('|'):
            cells = [c.strip() for c in line.strip('|').split('|')]
            if all(re.fullmatch(r':?-+:?', c) for c in cells): continue
            if not tbl: out.append('<table>'); tbl = True; tag = 'th'
            else: tag = 'td'
            out.append('<tr>' + ''.join(f'<{tag}>{inline(c)}</{tag}>' for c in cells) + '</tr>'); continue
        if tbl: out.append('</table>'); tbl = False
        m = re.match(r'\s*- \[( |x)\] (.*)', line)
        if m or re.match(r'\s*[-*] ', line):
            if not lst: out.append('<ul>'); lst = True
            if m: out.append(f'<li class="todo{" done" if m[1]=="x" else ""}"><span class="box">{"✓" if m[1]=="x" else ""}</span>{inline(m[2])}</li>')
            else: out.append('<li>' + inline(re.sub(r'^\s*[-*] ', '', line)) + '</li>')
            continue
        if lst: out.append('</ul>'); lst = False
        h = re.match(r'(#{1,4}) (.*)', line)
        if h: out.append(f'<h{len(h[1])+1}>{inline(h[2])}</h{len(h[1])+1}>')
        elif line.startswith('<!--'): out.append(f'<p class="marker">{html.escape(line)}</p>')
        elif line.strip(): out.append(f'<p>{inline(line)}</p>')
    if lst: out.append('</ul>')
    if tbl: out.append('</table>')
    return '\n'.join(out)

CSS = """body{margin:0;background:#f6f8fa;color:#1f2328;font:14px/1.55 -apple-system,Segoe UI,Helvetica,Arial,sans-serif}
.wrap{max-width:900px;margin:0 auto;padding:24px}.note{background:#fff8c5;border:1px solid #d4a72c66;border-radius:6px;padding:10px 14px;margin-bottom:16px}
.mr{background:#fff;border:1px solid #d0d7de;border-radius:8px;padding:6px 20px 18px}
h2,h3{border-bottom:1px solid #d0d7de;padding-bottom:4px;margin:18px 0 8px;font-size:16px}ul{padding-left:20px}
li.todo{list-style:none;margin-left:-18px}.box{display:inline-block;width:13px;height:13px;border:1px solid #6e7781;border-radius:3px;margin-right:7px;font-size:10px;line-height:11px;text-align:center;vertical-align:-2px}
li.done .box{background:#0969da;border-color:#0969da;color:#fff}code{background:#afb8c133;padding:1px 5px;border-radius:5px;font:12px ui-monospace,monospace}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border:1px solid #d0d7de;padding:5px 8px;text-align:left}th{background:#f6f8fa}
.marker{color:#6e7781;font:11px ui-monospace,monospace}img{max-width:100%}.issues{background:#ffebe9;border:1px solid #ff818266;border-radius:6px;padding:10px 14px;margin-bottom:16px}"""

if __name__ == '__main__':
    src, dst, title, note = sys.argv[1:5]
    extra = sys.argv[5] if len(sys.argv) > 5 else ''
    page = (f'<!doctype html><html><head><meta charset="utf-8"><title>{html.escape(title)}</title><style>{CSS}</style></head>'
            f'<body><div class="wrap"><h1 style="font-size:20px">{html.escape(title)}</h1><div class="note">{html.escape(note)}</div>'
            f'{extra}<div class="mr">{render(open(src).read())}</div></div></body></html>')
    open(dst, 'w').write(page)
    print(dst)
