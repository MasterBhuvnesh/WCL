"""Build the capacity-plan PDFs from their Markdown sources.

    python docs/pdf/build.py

Converts docs/SCALE_SINGLE_SERVER.md and docs/SCALE_ROUTED_MULTI_SERVER.md to
HTML (the subset of Markdown they use: headings, tables, fenced code, lists,
bold, inline code, links) and prints each to docs/pdf/<name>.pdf with headless
Chrome or Edge. A ```mermaid block is replaced by docs/pdf/<doc>-<n>.svg, drawn
by hand, because rendering Mermaid would need its JavaScript library.
"""

import html
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DOCS = HERE.parent
SOURCES = ["SCALE_SINGLE_SERVER.md", "SCALE_ROUTED_MULTI_SERVER.md"]
BROWSERS = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "google-chrome", "chromium", "msedge",
]

CSS = """
@page { size: A4; margin: 16mm 13mm 16mm 13mm; }
body { font: 9.6pt/1.42 "Segoe UI", Arial, sans-serif; color: #1a1a1a; }
h1 { font-size: 19pt; margin: 0 0 6pt; border-bottom: 2px solid #1f4e79; padding-bottom: 4pt; color: #1f4e79; }
h2 { font-size: 13.5pt; margin: 16pt 0 5pt; color: #1f4e79; border-bottom: 1px solid #c9d6e3; padding-bottom: 2pt; break-after: avoid; }
h3 { font-size: 11pt; margin: 12pt 0 4pt; color: #24425e; break-after: avoid; }
p, li { margin: 3pt 0; }
ul, ol { margin: 3pt 0 3pt 16pt; padding: 0; }
table { border-collapse: collapse; width: 100%; margin: 5pt 0 8pt; font-size: 8.3pt; break-inside: auto; }
tr { break-inside: avoid; }
th { background: #1f4e79; color: #fff; text-align: left; padding: 3pt 4pt; font-weight: 600; }
td { border-bottom: 1px solid #d5dde5; padding: 2.5pt 4pt; vertical-align: top; }
tr:nth-child(even) td { background: #f4f7fa; }
code { font: 8.3pt Consolas, "Courier New", monospace; background: #eef2f6; padding: 0 2pt; border-radius: 2pt; }
pre { background: #f4f6f8; border: 1px solid #d5dde5; border-left: 3px solid #1f4e79; padding: 5pt 7pt; font-size: 7.8pt; line-height: 1.3; white-space: pre-wrap; break-inside: avoid; }
th code { background: rgba(255,255,255,.18); color: #fff; }
pre code { background: none; padding: 0; font-size: 7.8pt; }
a { color: #1f4e79; text-decoration: none; }
.figure { text-align: center; margin: 6pt 0; break-inside: avoid; }
.figure svg, .figure img { max-width: 100%; }
.meta { color: #555; font-size: 8.5pt; margin-bottom: 8pt; }
"""


def inline(text: str) -> str:
    # Code spans become placeholders first, so bold/links may wrap them.
    codes: list[str] = []

    def stash(m: re.Match) -> str:
        codes.append(f"<code>{html.escape(m.group(1))}</code>")
        return f"\x00{len(codes) - 1}\x00"

    s = re.sub(r"`([^`]+)`", stash, text).replace("\\*", "\x01")  # \* = literal star
    s = html.escape(s, quote=False)
    s = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r'<a href="\2">\1</a>', s)
    s = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", s)
    s = re.sub(r"(?<![\w*])\*([^*\s][^*]*)\*(?![\w*])", r"<em>\1</em>", s)
    s = s.replace("&lt;br/&gt;", "<br/>").replace("&lt;br&gt;", "<br/>")
    s = s.replace("\x01", "*")
    return re.sub(r"\x00(\d+)\x00", lambda m: codes[int(m.group(1))], s)


def cells(row: str) -> list[str]:
    row = row.strip()
    if row.startswith("|"):
        row = row[1:]
    if row.endswith("|"):
        row = row[:-1]
    # split on pipes that are not inside inline code
    parts, buf, in_code = [], "", False
    for ch in row:
        if ch == "`":
            in_code = not in_code
        if ch == "|" and not in_code:
            parts.append(buf)
            buf = ""
        else:
            buf += ch
    parts.append(buf)
    return [p.strip() for p in parts]


def convert(md: str, stem: str) -> str:
    lines = md.splitlines()
    out, i, figure = [], 0, 0
    while i < len(lines):
        line = lines[i]
        if line.startswith("```"):
            lang = line[3:].strip()
            body = []
            i += 1
            while i < len(lines) and not lines[i].startswith("```"):
                body.append(lines[i])
                i += 1
            i += 1
            if lang == "mermaid":
                figure += 1
                svg = HERE / f"{stem}-{figure}.svg"
                if not svg.exists():
                    sys.exit(f"missing {svg} for the mermaid block")
                out.append(f'<div class="figure">{svg.read_text(encoding="utf-8")}</div>')
            else:
                out.append(f"<pre><code>{html.escape(chr(10).join(body))}</code></pre>")
            continue
        m = re.match(r"^(#{1,4})\s+(.*)", line)
        if m:
            n = len(m.group(1))
            out.append(f"<h{n}>{inline(m.group(2))}</h{n}>")
            i += 1
            continue
        if line.lstrip().startswith("|") and i + 1 < len(lines) and re.match(r"^\s*\|?\s*:?-{3,}", lines[i + 1]):
            head = cells(line)
            i += 2
            rows = []
            while i < len(lines) and lines[i].lstrip().startswith("|"):
                rows.append(cells(lines[i]))
                i += 1
            out.append("<table><thead><tr>" + "".join(f"<th>{inline(c)}</th>" for c in head) + "</tr></thead><tbody>")
            for r in rows:
                out.append("<tr>" + "".join(f"<td>{inline(c)}</td>" for c in r) + "</tr>")
            out.append("</tbody></table>")
            continue
        m = re.match(r"^(\s*)([-*]|\d+\.)\s+(.*)", line)
        if m:
            ordered = m.group(2)[0].isdigit()
            tag = "ol" if ordered else "ul"
            items = []
            while i < len(lines):
                m = re.match(r"^(\s*)([-*]|\d+\.)\s+(.*)", lines[i])
                if m:
                    items.append(m.group(3))
                elif lines[i].startswith("  ") and lines[i].strip() and items:
                    items[-1] += " " + lines[i].strip()  # continuation line
                else:
                    break
                i += 1
            out.append(f"<{tag}>" + "".join(f"<li>{inline(t)}</li>" for t in items) + f"</{tag}>")
            continue
        if not line.strip():
            i += 1
            continue
        para = [line.strip()]
        i += 1
        while i < len(lines) and lines[i].strip() and not re.match(r"^(#|```|\s*\||\s*([-*]|\d+\.)\s)", lines[i]):
            para.append(lines[i].strip())
            i += 1
        out.append(f"<p>{inline(' '.join(para))}</p>")
    return "\n".join(out)


def browser() -> str:
    for b in BROWSERS:
        if Path(b).exists() or shutil.which(b):
            return b
    sys.exit("no Chrome/Edge found to print the PDF")


def main() -> None:
    exe = browser()
    for name in SOURCES:
        src = DOCS / name
        stem = src.stem
        body = convert(src.read_text(encoding="utf-8"), stem)
        title = re.search(r"^# (.*)", src.read_text(encoding="utf-8"), re.M).group(1)
        page = f"<!DOCTYPE html><html><head><meta charset='utf-8'><title>{html.escape(title)}</title><style>{CSS}</style></head><body>{body}</body></html>"
        html_path = HERE / f"{stem}.html"
        pdf_path = HERE / f"{stem}.pdf"
        html_path.write_text(page, encoding="utf-8")
        subprocess.run([exe, "--headless=new", "--disable-gpu", "--no-pdf-header-footer",
                        f"--print-to-pdf={pdf_path}", html_path.as_uri()], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        html_path.unlink()
        print(f"{pdf_path.relative_to(DOCS.parent)}  {pdf_path.stat().st_size // 1024} KiB")


if __name__ == "__main__":
    main()
