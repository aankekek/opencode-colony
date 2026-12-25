#!/usr/bin/env python3
"""Validate ICM workspace structure, line budgets, stale paths, and links."""

from __future__ import annotations

import sys
from pathlib import Path

from links import check_links, iter_markdown_files

REQUIRED_CONTEXT_DIRS = [
    "_shared",
    "_map",
    "_tools",
    "_archive",
    "docs",
    "src",
    "src/core",
    "src/storage",
    "src/workspace",
    "src/runtime",
    "src/board",
    "src/bridge",
    "gui",
    "assets/colony_board",
    "scripts",
    "test",
]

REQUIRED_FILES = [
    "AGENTS.md",
    "CLAUDE.md",
    "CONTEXT.md",
    "_map/nouns.md",
    "_map/movements.md",
    "_map/impact.md",
    "_map/audit.md",
    "_shared/invariants.md",
    "_shared/conventions.md",
    "_shared/definition-of-done.md",
]

STALE_PATTERNS = [
    ("cd tools/opencode-colony", "stale flattened path 'cd tools/opencode-colony'"),
    ("docs/issues/", "ghost reference 'docs/issues/'"),
]

STALE_EXEMPT = {"_map/audit.md"}


def line_count(path: Path) -> int:
    return len(path.read_text(encoding="utf-8").splitlines())


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    errors: list[str] = []

    for rel in REQUIRED_FILES:
        if not (root / rel).is_file():
            errors.append(f"missing required file: {rel}")

    agents = root / "AGENTS.md"
    if agents.is_file():
        lines = line_count(agents)
        if lines > 60:
            errors.append(f"AGENTS.md exceeds 60-line budget ({lines} lines)")

    claude = root / "CLAUDE.md"
    if claude.is_file() and "@AGENTS.md" not in claude.read_text(encoding="utf-8"):
        errors.append("CLAUDE.md must contain '@AGENTS.md'")

    for rel_dir in REQUIRED_CONTEXT_DIRS:
        ctx_path = root / rel_dir / "CONTEXT.md"
        if not ctx_path.is_file():
            errors.append(f"missing scoped contract: {rel_dir}/CONTEXT.md")
        else:
            lines = line_count(ctx_path)
            if lines > 120:
                errors.append(f"{rel_dir}/CONTEXT.md exceeds 120-line budget ({lines} lines)")

    if (root / "tools" / "opencode-colony").exists():
        errors.append("legacy directory tools/opencode-colony still exists")

    for md_path in iter_markdown_files(root):
        rel = md_path.relative_to(root).as_posix()
        if rel in STALE_EXEMPT:
            continue
        text = md_path.read_text(encoding="utf-8")
        for needle, desc in STALE_PATTERNS:
            if needle in text:
                errors.append(f"{rel}: contains {desc}")

    errors.extend(check_links(root))

    if errors:
        print("ICM validation failed:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(
        f"check_icm.py: OK "
        f"({len(REQUIRED_CONTEXT_DIRS)} scoped CONTEXT.md contracts, "
        f"{len(iter_markdown_files(root))} active markdown files verified)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
