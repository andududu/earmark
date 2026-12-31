# Bundled text-recognition assets

These files are self-hosted copies of upstream OCR assets. The manifest records
their archive integrity, exact file hashes, sizes and source members. The
software's main licence does not replace the notices below.

## Engine and worker

Tesseract.js and Tesseract.js-core retain their Apache-2.0 texts in
`tesseract.js-LICENSE.txt` and `tesseract.js-core-LICENSE.txt`.

The upstream worker's extracted credits remain unchanged in
`worker.min.js.LICENSE.txt`. Complete notices for the four components named
there are also included:

| Component | Licence | Complete notice |
| --- | --- | --- |
| buffer | MIT | buffer-LICENSE.txt |
| ieee754 | BSD-3-Clause | ieee754-LICENSE.txt |
| regenerator-runtime | MIT | regenerator-runtime-LICENSE.txt |
| zlibjs | MIT | zlibjs-LICENSE.txt |

Their notice versions come from the upstream Tesseract.js release's pinned
package lock, identified in the manifest. Each notice is reproduced from a
checksum-pinned package archive without installing or executing the package.

## English language model

The npm package `@tesseract.js-data/eng` declares MIT in its package metadata.
That field is retained as upstream metadata, rather than applied to the model
as a replacement for its own licence.

The bundled `eng.traineddata.gz` is the package's `4.0.0_best_int` member. Its
bytes also match the upstream naptha/tessdata Git blob
`730a6a59010b9440e38dd85f9fe6b6bf0637e6eb`. The data's upstream Apache-2.0 text
is retained in `tessdata-LICENSE.txt`, itself pinned to Git blob
`261eeb9e9f8b2b4b0d119366dda99c6fd7d35c64`.

The [upstream data description](https://github.com/naptha/tessdata) explains
the relationship between the language-specific npm packages and these model
files. Package metadata and individual asset terms are recorded separately.

## Verify the included files

From the repository root, run this offline check with Python 3. It checks the
size and SHA-256 of every asset and notice listed in the bundled manifest.
It does not contact upstream servers, install packages or execute OCR code.

```sh
python3 - <<'PY_VERIFY'
import hashlib
import json
from pathlib import Path

root = Path("web/public/ocr/tesseract-6.0.1")
files = json.loads((root / "manifest.json").read_text())["files"]
failed = []
for name, expected in files.items():
    path = root / name
    if not path.is_file():
        failed.append(name)
        continue
    data = path.read_bytes()
    if len(data) != expected["bytes"] or hashlib.sha256(data).hexdigest() != expected["sha256"]:
        failed.append(name)
if failed:
    raise SystemExit("Verification failed: " + ", ".join(failed))
print(f"Verified {len(files)} bundled files against the manifest.")
PY_VERIFY
```

This checks consistency with the included manifest, not independent upstream
provenance or a rebuild of the minified worker. The manifest records the source
archives and integrity pins for a separate upstream comparison. The maintainer
vendoring script is not included in this preview.
