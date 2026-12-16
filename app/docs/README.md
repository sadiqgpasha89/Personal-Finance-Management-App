# Ledgerly documentation

| File | What it is |
|---|---|
| [Ledgerly-Intelligence-Guide.pdf](Ledgerly-Intelligence-Guide.pdf) | Guide to every algorithm and agentic solution: how each works, thresholds, worked examples, how to use it in the app, and where it stops being reliable. Every algorithm ends with a card stating its inputs, assumptions, limitations and status (real computation, estimate, synthetic data, or sandbox only). Covers categorization, statement reading with reconciliation, subscriptions and insights, forecasting, safe-to-spend, health score, debt, offers, UPI, cards, Account Aggregator and credit reports, and the assistant: built-in rules by default, an optional model chosen with `ASSISTANT_PROVIDER`, per-user consent for any external model, and the fallback. The cover shows the build date, base commit, verified test count and a source fingerprint. |
| `build/` | Source that generates the PDF: `build_guide.py`, `diagrams.py`, `kit.py`, the per-algorithm `register.py`, the data behind its charts (`chart_data.json`), and the fingerprint tools `meta.py` and `check_guide.py`. |

## Keeping the guide true

CI runs `python3 app/docs/build/check_guide.py` (standard library only). It fails when the PDF was built from different sources than the code now in the repository. The fingerprint covers the guide's build sources and the code it describes: `app/src/lib/domain`, `app/src/lib/chat`, the feature modules (statements, UPI, cards, goal schedules, offers, credit, deletion) and the service sources under `services/*/src`. Test files are excluded, so adding a test never forces a rebuild.

When it fails, update `build/` where the behaviour changed, then rebuild and commit the PDF:

```bash
python -m venv .venv && .venv/bin/pip install -r app/docs/build/requirements.txt
cd app
export LEDGERLY_TEST_COUNT=$(npx vitest run 2>&1 | grep -oP 'Tests\s+\K\d+' | head -1)   # the guide states it; the build refuses to run without it
PYTHONHASHSEED=0 ../.venv/bin/python docs/build/build_guide.py
python3 docs/build/check_guide.py
```

The build is deterministic: identical sources give a byte-identical PDF. It also refuses to run if an algorithm in the inventory has no entry in `build/register.py`, so a new algorithm cannot be added without stating its inputs, assumptions, limits and status.

Sample statements for trying the import (synthetic, not real accounts) live in `samples/statements/`, with ground truth used by the tests; regenerate them with `samples/statements/make_samples.py`.
