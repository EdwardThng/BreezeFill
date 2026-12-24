"""Build the local inspection viewer from this run's isolated form bank."""
import argparse
import json
import shutil
import sys
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))
from form_bank import key_for
from form_intake import read_widgets

parser = argparse.ArgumentParser()
parser.add_argument("bank", type=Path)
parser.add_argument("output", type=Path)
args = parser.parse_args()
args.output.mkdir(parents=True, exist_ok=True)
pages = []
for name, title in [("aia", "AIA"), ("ge", "Great Eastern")]:
    pdf = ROOT / "forms" / f"{name}_ghs_claim.pdf"
    data = pdf.read_bytes()
    schema_path = args.bank / f"{key_for(data)}.json"
    inventory = {}
    if schema_path.exists():
        schema = json.loads(schema_path.read_text())
        inventory = {w["id"]: w["interpretation"] for w in schema["widget_inventory"]}
    widgets, _ = read_widgets(data)
    with pymupdf.open(pdf) as doc:
        for page in doc:
            number = page.number + 1
            filename = f"{name}_ghs_claim{number}.png"
            page.get_pixmap(dpi=125).save(args.output / filename)
            items = []
            for i, w in enumerate(w for w in widgets if w.page == number):
                ref = f"p{number}-b{i}"
                items.append(dict(ref=ref, name=w.name, type=w.kind, rect=w.rect,
                                  answer=inventory.get(ref)))
            pages.append(dict(form=title, page=number, img=filename, items=items,
                              width=page.rect.width, height=page.rect.height))
(args.output / "pages.json").write_text(json.dumps(pages))
shutil.copyfile(Path(__file__).with_name("index.html"), args.output / "index.html")
