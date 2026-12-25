# `_tools/` — Mechanical ICM Validators

Zero-dependency Python 3 standard-library scripts enforcing repository structure and link integrity.

| File | Purpose | Run |
| --- | --- | --- |
| [links.py](links.py) | Verifies relative Markdown links across active `.md` files (skips `.git`, `node_modules`, `_archive`, `dist`, `__pycache__`) | `python3 _tools/links.py` |
| [check_icm.py](check_icm.py) | Checks required files, `AGENTS.md` (<=60 lines), `CLAUDE.md` (`@AGENTS.md`), all scoped `CONTEXT.md` (<=120 lines), absence of legacy `tools/opencode-colony/` and stale/ghost refs, then runs `links.py` | `bun run check:icm` |
