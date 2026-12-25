#!/usr/bin/env python3
"""Validate relative Markdown links across active ICM documentation."""

from __future__ import annotations

import re
import sys
from pathlib import Path

SKIP_DIRS = {".git", "node_modules", "_archive", "dist", "__pycache__"}
FENCE_RE = re.compile(r"```.*?```", re.DOTALL)
INLINE_CODE_RE = re.compile(r"`[^`\n]+`")
LINK_RE = re.compile(r"!?\[[^\]]*\]\(([^)]+)\)")
EXTERNAL_PREFIXES = ("http://", "https://", "mailto:", "colony://", "data:", "file://", "#")


def iter_markdown_files(root: Path) -> list[Path]:
    files: list[Path] = []
    for path in sorted(root.rglob("*.md")):
        if any(part in SKIP_DIRS for part in path.relative_to(root).parts):
            continue
        files.append(path)
    return files


def check_links(root: Path) -> list[str]:
    errors: list[str] = []
    for md_path in iter_markdown_files(root):
        text = md_path.read_text(encoding="utf-8")
        cleaned = FENCE_RE.sub("", text)
        cleaned = INLINE_CODE_RE.sub("", cleaned)
        for match in LINK_RE.finditer(cleaned):
            raw_target = match.group(1).strip()
            if not raw_target or raw_target.startswith(EXTERNAL_PREFIXES):
                continue
            # Drop optional link title and fragment
            target = raw_target.split()[0].split("#", 1)[0]
            if not target or target.startswith(EXTERNAL_PREFIXES):
                continue
            resolved = (md_path.parent / target).resolve()
            if not resolved.exists():
                rel_md = md_path.relative_to(root)
                errors.append(f"{rel_md}: broken link -> {raw_target}")
    return errors


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    errors = check_links(root)
    if errors:
        print("Broken Markdown links found:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1
    print(f"links.py: OK ({len(iter_markdown_files(root))} markdown files checked)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
