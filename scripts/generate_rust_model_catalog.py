#!/usr/bin/env python3
"""Sync the checked-in Python model_catalog.json into the sibling keel crate."""

from __future__ import annotations

import argparse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = (
    ROOT
    / "packages"
    / "agent-runtime"
    / "py"
    / "src"
    / "steerable_agent_runtime"
    / "model_catalog.json"
)
# The Rust resolver compiles this file from the sibling keel checkout.
OUTPUT = (
    ROOT.parent
    / "keel"
    / "packages"
    / "agent-runtime"
    / "rs"
    / "src"
    / "model_catalog.json"
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if not SOURCE.exists():
        raise SystemExit(f"missing source catalog: {SOURCE}")
    artifact = SOURCE.read_text(encoding="utf-8")
    if args.check:
        if not OUTPUT.exists() or OUTPUT.read_text(encoding="utf-8") != artifact:
            raise SystemExit(f"catalog drift: regenerate {OUTPUT}")
        print(f"catalog up to date: {OUTPUT}")
        return 0
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(artifact, encoding="utf-8")
    print(f"wrote {OUTPUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
