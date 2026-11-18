/**
 * The PyMuPDF helper, run as `python -I -c <script> <pdf>`. Kept inline so
 * the library has no data files to locate after bundling. It prints one JSON
 * document: the PyMuPDF version, the metadata title, and every page's text
 * blocks in the PDF's content order (column-wise for most layouts). `--version` prints the version.
 */
export const PYMUPDF_SCRIPT = String.raw`
import json, sys
import pymupdf
if sys.argv[1:] == ["--version"]:
    print(pymupdf.VersionBind)
    sys.exit(0)
doc = pymupdf.open(sys.argv[1])
pages = []
for index, page in enumerate(doc):
    blocks = []
    for b in page.get_text("blocks"):
        x0, y0, x1, y1, text, _no, kind = b[:7]
        if kind != 0:
            continue
        text = text.strip()
        if text:
            blocks.append({"text": text, "bbox": [round(x0, 2), round(y0, 2), round(x1, 2), round(y1, 2)]})
    pages.append({"page": index + 1, "blocks": blocks})
title = (doc.metadata or {}).get("title") or None
json.dump({"version": pymupdf.VersionBind, "title": title, "pages": pages}, sys.stdout)
`;
