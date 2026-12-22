#!/usr/bin/env python3
"""Verify `@steerable/agent-protocol` / `steerable-agent-protocol` 1.0.0 contract freeze.

Enforces backward-compatible evolution against `spec/protocol-freeze-1.0.0.json`:
  1. Every frozen schema in `spec/**/*.schema.json` still exists with its `$id` and `title`.
  2. No frozen property was removed or narrowed to drop previously accepted JSON types.
  3. No frozen schema tightened `required` by adding new mandatory fields on existing objects.
  4. No frozen enum value was removed.
  5. Every schema `title` is exported by both `packages/agent-protocol/ts/src/index.ts`
     and `steerable_agent_protocol`, and both declare `PROTOCOL_CONTRACT_VERSION == "1.0.0"`.
  6. Every JSON fixture in `spec/**/fixtures/*.json` validates against its generated
     Pydantic schema in `steerable_agent_protocol`.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SPEC_DIR = ROOT / "spec"
BASELINE_PATH = SPEC_DIR / "protocol-freeze-1.0.0.json"
TS_INDEX_PATH = ROOT / "packages/agent-protocol/ts/src/index.ts"
PY_SRC_DIR = ROOT / "packages/agent-protocol/py/src"


def _normalize_types(node: dict[str, Any]) -> list[str]:
    raw_type = node.get("type")
    out: set[str] = set()
    if isinstance(raw_type, str):
        out.add(raw_type)
    elif isinstance(raw_type, list):
        out.update(str(t) for t in raw_type)
    for key in ("anyOf", "oneOf"):
        variants = node.get(key)
        if isinstance(variants, list):
            for variant in variants:
                if isinstance(variant, dict):
                    out.update(_normalize_types(variant))
    if "$ref" in node:
        out.add(f"$ref:{node['$ref']}")
    return sorted(out)


def _extract_object_shape(node: dict[str, Any]) -> dict[str, Any]:
    props_raw = node.get("properties")
    props: dict[str, Any] = {}
    if isinstance(props_raw, dict):
        for prop_name in sorted(props_raw):
            prop_schema = props_raw[prop_name]
            if not isinstance(prop_schema, dict):
                continue
            entry: dict[str, Any] = {
                "types": _normalize_types(prop_schema),
            }
            if isinstance(prop_schema.get("enum"), list):
                entry["enum"] = sorted(json.dumps(v) for v in prop_schema["enum"])
            props[prop_name] = entry
    required = (
        sorted(str(r) for r in node["required"])
        if isinstance(node.get("required"), list)
        else []
    )
    top_enum = (
        sorted(json.dumps(v) for v in node["enum"])
        if isinstance(node.get("enum"), list)
        else []
    )
    out: dict[str, Any] = {
        "types": _normalize_types(node),
        "required": required,
        "properties": props,
    }
    if top_enum:
        out["enum"] = top_enum
    return out


def _summarize_schema(schema: dict[str, Any], rel_path: str) -> dict[str, Any]:
    defs_raw = schema.get("$defs") or schema.get("definitions") or {}
    defs: dict[str, Any] = {}
    if isinstance(defs_raw, dict):
        for def_name in sorted(defs_raw):
            def_node = defs_raw[def_name]
            if isinstance(def_node, dict):
                defs[def_name] = _extract_object_shape(def_node)
    return {
        "path": rel_path,
        "id": schema.get("$id"),
        "title": schema.get("title"),
        "root": _extract_object_shape(schema),
        "defs": defs,
    }


def _collect_current_snapshot() -> dict[str, Any]:
    schema_files = sorted(SPEC_DIR.rglob("*.schema.json"))
    schemas: dict[str, Any] = {}
    for file_path in schema_files:
        rel = file_path.relative_to(ROOT).as_posix()
        data = json.loads(file_path.read_text(encoding="utf-8"))
        title = data.get("title")
        if not title:
            continue
        schemas[str(title)] = _summarize_schema(data, rel)

    ts_index_text = TS_INDEX_PATH.read_text(encoding="utf-8")
    ts_generated = sorted(
        re.findall(r'export \* from "\./generated/([A-Za-z0-9_]+)\.js";', ts_index_text)
    )
    ts_handwritten = sorted(
        re.findall(r'export \* from "\./([a-z0-9-]+)\.js";', ts_index_text)
    )
    contract_match = re.search(
        r'PROTOCOL_CONTRACT_VERSION\s*=\s*"([^"]+)"', ts_index_text
    )
    ts_contract_version = contract_match.group(1) if contract_match else None

    if str(PY_SRC_DIR) not in sys.path:
        sys.path.insert(0, str(PY_SRC_DIR))
    import steerable_agent_protocol as py_proto  # noqa: WPS433

    py_contract_version = getattr(py_proto, "PROTOCOL_CONTRACT_VERSION", None)
    py_symbols = sorted(
        name
        for name in dir(py_proto)
        if not name.startswith("_") and name[0].isupper()
    )

    return {
        "contractVersion": "1.0.0",
        "tsContractVersion": ts_contract_version,
        "pyContractVersion": py_contract_version,
        "tsGeneratedExports": ts_generated,
        "tsHandwrittenModules": ts_handwritten,
        "pyExportedSymbols": py_symbols,
        "schemas": schemas,
    }


def _compare_object_shape(
    label: str, frozen: dict[str, Any], current: dict[str, Any], problems: list[str]
) -> None:
    frozen_req = set(frozen.get("required") or [])
    current_req = set(current.get("required") or [])
    added_req = sorted(current_req - frozen_req)
    if added_req:
        problems.append(
            f"{label}: added breaking required field(s) after 1.0.0 freeze: {added_req}"
        )

    frozen_enum = set(frozen.get("enum") or [])
    current_enum = set(current.get("enum") or [])
    removed_enum = sorted(frozen_enum - current_enum)
    if removed_enum:
        problems.append(f"{label}: removed frozen enum value(s): {removed_enum}")

    frozen_props = frozen.get("properties") or {}
    current_props = current.get("properties") or {}
    for prop_name, frozen_prop in frozen_props.items():
        if prop_name not in current_props:
            problems.append(f"{label}: removed frozen property '{prop_name}'")
            continue
        cur_prop = current_props[prop_name]
        missing_types = sorted(
            set(frozen_prop.get("types") or []) - set(cur_prop.get("types") or [])
        )
        if missing_types:
            problems.append(
                f"{label}.{prop_name}: narrowed or changed frozen type(s), missing {missing_types}"
            )
        removed_prop_enum = sorted(
            set(frozen_prop.get("enum") or []) - set(cur_prop.get("enum") or [])
        )
        if removed_prop_enum:
            problems.append(
                f"{label}.{prop_name}: removed frozen enum value(s): {removed_prop_enum}"
            )


def _validate_fixtures(py_proto: Any, problems: list[str]) -> int:
    fixtures = sorted(SPEC_DIR.rglob("fixtures/*.json"))
    validated = 0
    for fixture_path in fixtures:
        title = fixture_path.stem
        model_cls = getattr(py_proto, title, None)
        if model_cls is None or not hasattr(model_cls, "model_validate"):
            problems.append(
                f"fixture {fixture_path.relative_to(ROOT)}: no Pydantic model '{title}' in steerable_agent_protocol"
            )
            continue
        payload = json.loads(fixture_path.read_text(encoding="utf-8"))
        try:
            model_cls.model_validate(payload)
            validated += 1
        except Exception as exc:  # noqa: BLE001
            problems.append(
                f"fixture {fixture_path.relative_to(ROOT)} failed validation: {exc}"
            )
    return validated


def check_freeze() -> tuple[list[str], dict[str, Any], int]:
    problems: list[str] = []
    current = _collect_current_snapshot()

    if current["tsContractVersion"] != "1.0.0":
        problems.append(
            f"TS PROTOCOL_CONTRACT_VERSION must be '1.0.0', got {current['tsContractVersion']!r}"
        )
    if current["pyContractVersion"] != "1.0.0":
        problems.append(
            f"Python PROTOCOL_CONTRACT_VERSION must be '1.0.0', got {current['pyContractVersion']!r}"
        )

    schema_titles = set(current["schemas"].keys())
    ts_exports = set(current["tsGeneratedExports"])
    py_exports = set(current["pyExportedSymbols"])

    missing_in_ts = sorted(schema_titles - ts_exports)
    if missing_in_ts:
        problems.append(
            f"packages/agent-protocol/ts/src/index.ts is missing schema export(s): {missing_in_ts}"
        )
    missing_in_py = sorted(schema_titles - py_exports)
    if missing_in_py:
        problems.append(
            f"steerable_agent_protocol is missing generated class(es): {missing_in_py}"
        )

    if not BASELINE_PATH.exists():
        problems.append(
            f"Missing {BASELINE_PATH.relative_to(ROOT)} (run with --write-baseline to initialize)"
        )
        return problems, current, 0

    baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
    if baseline.get("contractVersion") != "1.0.0":
        problems.append("Baseline contractVersion must be '1.0.0'")

    for mod in baseline.get("tsHandwrittenModules") or []:
        if mod not in current["tsHandwrittenModules"]:
            problems.append(f"Removed frozen TS module re-export './{mod}.js'")

    frozen_schemas = baseline.get("schemas") or {}
    for title, frozen_schema in frozen_schemas.items():
        if title not in current["schemas"]:
            problems.append(f"Removed frozen schema '{title}' ({frozen_schema.get('path')})")
            continue
        cur_schema = current["schemas"][title]
        if cur_schema.get("id") != frozen_schema.get("id"):
            problems.append(
                f"Schema '{title}' changed $id from {frozen_schema.get('id')!r} to {cur_schema.get('id')!r}"
            )
        _compare_object_shape(title, frozen_schema["root"], cur_schema["root"], problems)
        frozen_defs = frozen_schema.get("defs") or {}
        cur_defs = cur_schema.get("defs") or {}
        for def_name, frozen_def in frozen_defs.items():
            if def_name not in cur_defs:
                problems.append(f"{title}.$defs.{def_name}: removed frozen definition")
                continue
            _compare_object_shape(
                f"{title}.$defs.{def_name}", frozen_def, cur_defs[def_name], problems
            )

    import steerable_agent_protocol as py_proto  # noqa: WPS433

    validated_fixtures = _validate_fixtures(py_proto, problems)
    return problems, current, validated_fixtures


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--write-baseline",
        action="store_true",
        help="Write spec/protocol-freeze-1.0.0.json from the current spec tree.",
    )
    args = parser.parse_args()

    if args.write_baseline:
        snapshot = _collect_current_snapshot()
        BASELINE_PATH.write_text(
            f"{json.dumps(snapshot, indent=2, sort_keys=True)}\n", encoding="utf-8"
        )
        print(
            f"Wrote {BASELINE_PATH.relative_to(ROOT)} "
            f"({len(snapshot['schemas'])} schemas frozen at contract {snapshot['contractVersion']})"
        )
        return 0

    problems, current, validated_fixtures = check_freeze()
    if problems:
        for item in problems:
            print(f"ERROR: {item}", file=sys.stderr)
        return 1

    print(
        f"OK: agent-protocol {current['contractVersion']} contract freeze verified "
        f"({len(current['schemas'])} schemas, {validated_fixtures} fixtures, TS & Python parity intact)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
