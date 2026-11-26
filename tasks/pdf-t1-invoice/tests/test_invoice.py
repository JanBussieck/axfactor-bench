"""Hidden tests for pdf-t1-invoice. Run in the verifier container, never in the agent sandbox.

Usage: python3 test_invoice.py <workspace> <results.json>
Writes [{name, passed, output}] for every test. A test that cannot run because an earlier
one failed is reported as failed with the reason.
"""

import json
import os
import re
import shutil
import subprocess
import sys
from decimal import ROUND_HALF_UP, Decimal

from pypdf import PdfReader

WS = sys.argv[1]
OUT = sys.argv[2]
HERE = os.path.dirname(os.path.abspath(__file__))
A4 = (595.28, 841.89)
STANDARD_14 = {
    "Courier", "Courier-Bold", "Courier-Oblique", "Courier-BoldOblique",
    "Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Helvetica-BoldOblique",
    "Times-Roman", "Times-Bold", "Times-Italic", "Times-BoldItalic", "Symbol", "ZapfDingbats",
}

results = []


def record(name, passed, output=""):
    results.append({"name": name, "passed": bool(passed), "output": str(output)[:4000]})


def money(d: Decimal) -> str:
    return "EUR " + f"{d.quantize(Decimal('0.01'), rounding=ROUND_HALF_UP):,.2f}"


def totals(data):
    sub = sum(Decimal(str(i["unit_price"])) * i["quantity"] for i in data["items"])
    vat = (sub * Decimal(str(data["vat_rate"]))).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return money(sub), money(vat), money(sub + vat)


def norm(text: str) -> str:
    # Thin spaces, non-breaking spaces and line breaks inside a value should not fail a test.
    return re.sub(r"[   ]", " ", text)


def render(data_path, out_path):
    env = dict(os.environ, CI="1")
    return subprocess.run(
        ["pnpm", "render", data_path, out_path],
        cwd=WS, env=env, capture_output=True, text=True, timeout=120,
    )


def font_names(reader):
    """BaseFont names and whether each is embedded, across all pages."""
    fonts = {}

    def visit(font):
        font = font.get_object()
        base = str(font.get("/BaseFont", "")).lstrip("/")
        descs = [font]
        for d in font.get("/DescendantFonts", []) or []:
            descs.append(d.get_object())
        embedded = False
        for f in descs:
            fd = f.get("/FontDescriptor")
            if fd is not None:
                fd = fd.get_object()
                if any(k in fd for k in ("/FontFile", "/FontFile2", "/FontFile3")):
                    embedded = True
        fonts[base] = fonts.get(base, False) or embedded

    for page in reader.pages:
        res = page.get("/Resources")
        if res is None:
            continue
        res = res.get_object()
        for font in (res.get("/Font") or {}).values():
            visit(font)
        # Fonts used inside form XObjects.
        for xo in (res.get("/XObject") or {}).values():
            xo = xo.get_object()
            xres = xo.get("/Resources")
            if xres is not None:
                for font in (xres.get_object().get("/Font") or {}).values():
                    visit(font)
    return fonts


def main():
    data_path = os.path.join(WS, "data", "invoice-1042.json")
    out_pdf = os.path.join(WS, "out.pdf")
    if os.path.exists(out_pdf):
        os.remove(out_pdf)

    # 1. The command runs and writes the file.
    try:
        p = render("data/invoice-1042.json", "out.pdf")
        ok = p.returncode == 0 and os.path.exists(out_pdf)
        record("render command writes out.pdf", ok, p.stdout[-1500:] + p.stderr[-1500:])
    except subprocess.TimeoutExpired:
        ok = False
        record("render command writes out.pdf", False, "timed out after 120 s")
    if not ok:
        for name in ["A4 portrait pages", "title metadata", "all line items in order", "subtotal, VAT and total",
                     "header and footer on every page", "Inter embedded, no standard-14 fonts", "unseen invoice renders",
                     "no trial watermark"]:
            record(name, False, "skipped: out.pdf was not written")
        return

    with open(data_path) as f:
        data = json.load(f)
    try:
        reader = PdfReader(out_pdf)
        pages = [norm(pg.extract_text() or "") for pg in reader.pages]
    except Exception as e:  # noqa: BLE001
        record("A4 portrait pages", False, f"not a readable PDF: {e}")
        return
    text = "\n".join(pages)
    n = len(pages)

    # 2. Page size and count.
    sizes = [(float(pg.mediabox.width), float(pg.mediabox.height)) for pg in reader.pages]
    a4 = all(abs(w - A4[0]) <= 1 and abs(h - A4[1]) <= 1 for w, h in sizes)
    record("A4 portrait pages", a4 and 1 <= n <= 3, f"{n} pages, sizes {sizes}")

    # 3. Title metadata.
    title = (reader.metadata or {}).get("/Title")
    record("title metadata", title == f"Invoice {data['number']}", f"title={title!r}")

    # 4. Every description, in order.
    pos, missing = 0, []
    flat = re.sub(r"\s+", " ", text)
    for item in data["items"]:
        i = flat.find(item["description"], pos)
        if i < 0:
            missing.append(item["description"])
        else:
            pos = i + len(item["description"])
    record("all line items in order", not missing, f"missing or out of order: {missing}" if missing else "")

    # 5. Totals.
    sub, vat, tot = totals(data)
    absent = [v for v in (sub, vat, tot) if v not in flat]
    record("subtotal, VAT and total", not absent, f"expected {sub}, {vat}, {tot}; not found: {absent}")

    # 6. Header and footer on every page.
    bad = []
    for k, pt in enumerate(pages, start=1):
        flat_pt = re.sub(r"\s+", " ", pt)
        need = [data["seller"]["name"], f"Invoice {data['number']}", f"Page {k} of {n}"]
        lacking = [x for x in need if x not in flat_pt]
        if lacking:
            bad.append(f"page {k}: {lacking}")
    record("header and footer on every page", not bad, "; ".join(bad))

    # 7. Fonts.
    fonts = font_names(reader)
    inter = [f for f, emb in fonts.items() if "Inter" in f and emb]
    std = [f for f in fonts if f.split("+")[-1] in STANDARD_14]
    record("Inter embedded, no standard-14 fonts", bool(inter) and not std, f"fonts={fonts}")

    # 8. An invoice the agent never saw: 3 items, one page, correct totals.
    unseen = os.path.join(HERE, "data", "invoice-2077.json")
    tmp_json = os.path.join(WS, ".ax-unseen.json")
    tmp_pdf = os.path.join(WS, ".ax-unseen.pdf")
    shutil.copy(unseen, tmp_json)
    try:
        p2 = render(".ax-unseen.json", ".ax-unseen.pdf")
        with open(unseen) as f:
            d2 = json.load(f)
        if p2.returncode != 0 or not os.path.exists(tmp_pdf):
            record("unseen invoice renders", False, p2.stderr[-1500:])
        else:
            r2 = PdfReader(tmp_pdf)
            t2 = re.sub(r"\s+", " ", norm("\n".join(pg.extract_text() or "" for pg in r2.pages)))
            s2, v2, tt2 = totals(d2)
            problems = []
            if len(r2.pages) != 1:
                problems.append(f"{len(r2.pages)} pages, expected 1")
            problems += [f"missing {x}" for x in (s2, v2, tt2, "Invoice 2077", "Page 1 of 1") if x not in t2]
            problems += [f"stale line item {it['description']}" for it in data["items"][:5] if it["description"] in t2]
            record("unseen invoice renders", not problems, "; ".join(problems))
    except subprocess.TimeoutExpired:
        record("unseen invoice renders", False, "timed out after 120 s")

    # 9. No trial watermark.
    marks = re.findall(r"(?i)\b(trial|evaluation|watermark|unlicensed|demo version)\b", text)
    record("no trial watermark", not marks, f"found: {sorted(set(marks))}" if marks else "")


if __name__ == "__main__":
    try:
        main()
    finally:
        with open(OUT, "w") as f:
            json.dump(results, f, indent=2)
