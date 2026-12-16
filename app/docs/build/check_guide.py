"""Fails (exit 1) when the committed PDF no longer matches the code and guide sources it describes.
Usage: python app/docs/build/check_guide.py        (standard library only)
Fix:   rebuild the guide, see app/docs/README.md."""
import os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import meta

pdf = os.path.join(meta.HERE, "..", "Ledgerly-Intelligence-Guide.pdf")
data = open(pdf, "rb").read()
m = re.search(rb"source-sha256:([0-9a-f]{64})", data)
if not m:
    print("STALE: the PDF carries no source fingerprint; rebuild it (app/docs/README.md)"); sys.exit(1)
embedded, now = m.group(1).decode(), meta.source_hash()
if embedded != now:
    print(f"STALE: Ledgerly-Intelligence-Guide.pdf was built from sources {embedded[:12]}, the code is now {now[:12]}.")
    print("Rebuild it (see app/docs/README.md) and commit the PDF. Covered files:")
    for f in meta.source_files(): print("  " + f)
    sys.exit(1)
print(f"OK: guide matches its sources ({now[:12]}, {len(meta.source_files())} files)")
