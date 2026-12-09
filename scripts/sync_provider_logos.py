#!/usr/bin/env python3
"""Sync and optimize real SVG provider logos from models.dev for agent-shell/web.

Generates two JSON maps under packages/agent-shell/web/src/components/settings/:
  - provider-logos-featured.json: synchronous bundle for featured providers
  - provider-logos-catalog.json: lazy-loaded deduplicated bundle for all other providers

Usage:
  python3 scripts/sync_provider_logos.py                # fetch live from models.dev
  python3 scripts/sync_provider_logos.py --from-cache /tmp/models_dev_logos.json
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import re
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG_PATH = ROOT / "packages/agent-runtime/py/src/steerable_agent_runtime/model_catalog.json"
WEB_SETTINGS_DIR = ROOT / "packages/agent-shell/web/src/components/settings"
FEATURED_OUT = WEB_SETTINGS_DIR / "provider-logos-featured.json"
CATALOG_OUT = WEB_SETTINGS_DIR / "provider-logos-catalog.json"

FEATURED_IDS = {
    "deepseek",
    "alibaba-cn",
    "moonshotai-cn",
    "zhipuai",
    "openai",
    "anthropic",
    "google",
    "openrouter",
    "xai",
    "groq",
    "lmstudio",
}

MAX_SVG_BYTES = 28_000


def fetch_svg(pid: str) -> tuple[str, int, str, str]:
    url = f"https://models.dev/logos/{pid}.svg"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "steerable-catalog/1.0"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = resp.read().decode("utf-8", errors="replace")
            return pid, resp.status, hashlib.md5(data.encode("utf-8")).hexdigest(), data
    except Exception:
        return pid, 0, "", ""


def sanitize_svg(pid: str, raw: str) -> dict[str, object] | None:
    text = raw.strip()
    # Remove XML prolog, doctype, comments
    text = re.sub(r"<\?xml[\s\S]*?\?>", "", text, flags=re.IGNORECASE)
    text = re.sub(r"<!DOCTYPE[\s\S]*?>", "", text, flags=re.IGNORECASE)
    text = re.sub(r"<!--[\s\S]*?-->", "", text)
    # Strip any script tags or inline event handlers defensively
    text = re.sub(r"<script[\s\S]*?</script>", "", text, flags=re.IGNORECASE)
    text = re.sub(r"\son[a-z]+\s*=\s*(?:\"[^\"]*\"|'[^']*')", "", text, flags=re.IGNORECASE)

    match = re.search(r"<svg\b([^>]*)>([\s\S]*?)</svg>", text, flags=re.IGNORECASE)
    if not match:
        return None
    attrs_raw, inner = match.group(1), match.group(2).strip()
    if not inner:
        return None

    # Extract viewBox or fall back to width/height
    vb_match = re.search(r'viewBox\s*=\s*["\']([^"\']+)["\']', attrs_raw, flags=re.IGNORECASE)
    if vb_match:
        view_box = " ".join(vb_match.group(1).split())
    else:
        w_m = re.search(r'\bwidth\s*=\s*["\']([0-9.]+)', attrs_raw, flags=re.IGNORECASE)
        h_m = re.search(r'\bheight\s*=\s*["\']([0-9.]+)', attrs_raw, flags=re.IGNORECASE)
        w = w_m.group(1) if w_m else "24"
        h = h_m.group(1) if h_m else "24"
        view_box = f"0 0 {w} {h}"

    # Check root fill/stroke attributes
    root_fill_m = re.search(r'\bfill\s*=\s*["\']([^"\']+)["\']', attrs_raw, flags=re.IGNORECASE)
    root_fill = root_fill_m.group(1).strip() if root_fill_m else None

    # Minify inter-tag whitespace
    inner = re.sub(r">\s+<", "><", inner)
    inner = re.sub(r"\s{2,}", " ", inner)

    # Namespace internal IDs (clipPath / linearGradient / mask) to avoid DOM collisions
    safe_prefix = re.sub(r"[^a-zA-Z0-9_-]", "_", pid)
    ids = set(re.findall(r'\bid\s*=\s*["\']([^"\']+)["\']', inner))
    for old_id in sorted(ids, key=len, reverse=True):
        new_id = f"pl_{safe_prefix}_{old_id}"
        inner = re.sub(rf'\bid\s*=\s*"{re.escape(old_id)}"', f'id="{new_id}"', inner)
        inner = re.sub(rf"\bid\s*=\s*'{re.escape(old_id)}'", f"id='{new_id}'", inner)
        inner = inner.replace(f"url(#{old_id})", f"url(#{new_id})")
        inner = inner.replace(f'href="#{old_id}"', f'href="#{new_id}"')
        inner = inner.replace(f"href='#{old_id}'", f"href='#{new_id}'")

    if len(inner.encode("utf-8")) > MAX_SVG_BYTES:
        return None

    mono = "currentColor" in inner or (root_fill == "currentColor")
    entry: dict[str, object] = {"v": view_box, "b": inner}
    if root_fill and root_fill != "none":
        entry["f"] = root_fill
    if mono:
        entry["m"] = 1
    return entry


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--from-cache", type=Path, default=None)
    args = parser.parse_args()

    with CATALOG_PATH.open("r", encoding="utf-8") as fh:
        cat = json.load(fh)
    providers = sorted(cat["providers"].keys())

    if args.from_cache and args.from_cache.exists():
        raw_map: dict[str, str] = json.loads(args.from_cache.read_text(encoding="utf-8"))
    else:
        _, _, fallback_hash, _ = fetch_svg("__nonexistent_provider_xyz__")
        raw_map = {}
        with concurrent.futures.ThreadPoolExecutor(max_workers=24) as pool:
            for pid, status, digest, data in pool.map(fetch_svg, providers):
                if status == 200 and digest != fallback_hash and "<svg" in data:
                    raw_map[pid] = data

    featured_map: dict[str, dict[str, object]] = {}
    catalog_svgs: dict[str, dict[str, object]] = {}
    catalog_aliases: dict[str, str] = {}
    seen_body_hash: dict[str, str] = {}

    for pid in sorted(raw_map.keys()):
        sanitized = sanitize_svg(pid, raw_map[pid])
        if not sanitized:
            continue
        if pid in FEATURED_IDS:
            featured_map[pid] = sanitized
            continue
        # Deduplicate identical SVGs (ignoring namespaced IDs by hashing raw normalized SVG)
        raw_sig = hashlib.md5(re.sub(r"\s+", " ", raw_map[pid].strip()).encode("utf-8")).hexdigest()
        if raw_sig in seen_body_hash:
            catalog_aliases[pid] = seen_body_hash[raw_sig]
        else:
            seen_body_hash[raw_sig] = pid
            catalog_svgs[pid] = sanitized

    FEATURED_OUT.write_text(
        json.dumps(featured_map, ensure_ascii=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    CATALOG_OUT.write_text(
        json.dumps(
            {"svgs": catalog_svgs, "aliases": catalog_aliases},
            ensure_ascii=False,
            separators=(",", ":"),
        )
        + "\n",
        encoding="utf-8",
    )
    print(
        f"Wrote {len(featured_map)} featured logos ({FEATURED_OUT.stat().st_size} bytes) "
        f"and {len(catalog_svgs)} unique + {len(catalog_aliases)} aliased catalog logos "
        f"({CATALOG_OUT.stat().st_size} bytes)"
    )


if __name__ == "__main__":
    main()
