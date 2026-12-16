"""Build metadata and the source fingerprint used by the stale-document check.

The fingerprint covers the guide's own build sources plus the code the guide describes. It is embedded in the PDF
(Keywords field) and recomputed by check_guide.py in CI: if the code or the guide sources change and the PDF was
not rebuilt, the check fails.  Test files are excluded on purpose (a new test must not force a rebuild).
"""
import glob, hashlib, os, subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))          # repository root
PATTERNS = [
    "app/docs/build/*.py", "app/docs/build/chart_data.json",          # the guide itself
    "app/src/lib/domain/*.ts", "app/src/lib/chat/*.ts",               # algorithms and assistant
    "app/src/lib/statements.ts", "app/src/lib/upi.ts", "app/src/lib/cards.ts", "app/src/lib/goalsched.ts",
    "app/src/lib/offers.ts", "app/src/lib/deletion.ts", "app/src/lib/credit.ts",
    "services/assistant/src/*.ts", "services/aggregator/src/*.ts", "services/bureau/src/*.ts", "services/scheduler/src/*.ts",
]


def source_files():
    out = set()
    for pat in PATTERNS:
        for f in glob.glob(os.path.join(ROOT, pat)):
            rel = os.path.relpath(f, ROOT).replace(os.sep, "/")
            if rel.endswith(".test.ts") or rel.endswith("/eval.ts") or "__pycache__" in rel or rel.endswith("check_guide.py"):
                continue
            out.add(rel)
    return sorted(out)


def source_hash():
    h = hashlib.sha256()
    for rel in source_files():
        with open(os.path.join(ROOT, rel), "rb") as fh:
            h.update(rel.encode() + b"\0" + hashlib.sha256(fh.read()).digest())
    return h.hexdigest()


def git(*args):
    try:
        return subprocess.run(["git", "-C", ROOT, *args], capture_output=True, text=True, check=True).stdout.strip()
    except Exception:
        return ""
