import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as protocol from "../src/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../..");
const BASELINE_PATH = path.join(REPO_ROOT, "spec", "protocol-freeze-1.0.0.json");
const SPEC_DIR = path.join(REPO_ROOT, "spec");

interface FrozenPropertyShape {
  types: string[];
  enum?: string[];
}

interface FrozenObjectShape {
  types: string[];
  required: string[];
  properties: Record<string, FrozenPropertyShape>;
  enum?: string[];
}

interface FrozenSchemaRecord {
  path: string;
  id: string;
  title: string;
  root: FrozenObjectShape;
  defs: Record<string, FrozenObjectShape>;
}

interface ProtocolFreezeBaseline {
  contractVersion: string;
  tsContractVersion: string;
  pyContractVersion: string;
  tsGeneratedExports: string[];
  tsHandwrittenModules: string[];
  pyExportedSymbols: string[];
  schemas: Record<string, FrozenSchemaRecord>;
}

function normalizeTypes(node: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const rawType = node.type;
  if (typeof rawType === "string") {
    out.add(rawType);
  } else if (Array.isArray(rawType)) {
    for (const item of rawType) out.add(String(item));
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const variants = node[key];
    if (Array.isArray(variants)) {
      for (const variant of variants) {
        if (variant && typeof variant === "object" && !Array.isArray(variant)) {
          for (const t of normalizeTypes(variant as Record<string, unknown>)) {
            out.add(t);
          }
        }
      }
    }
  }
  if (typeof node.$ref === "string") {
    out.add(`$ref:${node.$ref}`);
  }
  return [...out].sort();
}

function extractObjectShape(node: Record<string, unknown>): FrozenObjectShape {
  const props: Record<string, FrozenPropertyShape> = {};
  const rawProps = node.properties;
  if (rawProps && typeof rawProps === "object" && !Array.isArray(rawProps)) {
    for (const key of Object.keys(rawProps).sort()) {
      const propNode = (rawProps as Record<string, unknown>)[key];
      if (!propNode || typeof propNode !== "object" || Array.isArray(propNode)) continue;
      const p = propNode as Record<string, unknown>;
      const entry: FrozenPropertyShape = { types: normalizeTypes(p) };
      if (Array.isArray(p.enum)) {
        entry.enum = p.enum.map((v) => JSON.stringify(v)).sort();
      }
      props[key] = entry;
    }
  }
  const required = Array.isArray(node.required) ? node.required.map(String).sort() : [];
  const topEnum = Array.isArray(node.enum)
    ? node.enum.map((v) => JSON.stringify(v)).sort()
    : undefined;
  return {
    types: normalizeTypes(node),
    required,
    properties: props,
    ...(topEnum && topEnum.length > 0 ? { enum: topEnum } : {}),
  };
}

export function diffObjectShapeAgainstFreeze(
  label: string,
  frozen: FrozenObjectShape,
  current: FrozenObjectShape,
): string[] {
  const errors: string[] = [];
  const addedRequired = current.required.filter((r) => !frozen.required.includes(r));
  if (addedRequired.length > 0) {
    errors.push(`${label}: added breaking required field(s): ${addedRequired.join(", ")}`);
  }

  const removedTopEnum = (frozen.enum ?? []).filter((v) => !(current.enum ?? []).includes(v));
  if (removedTopEnum.length > 0) {
    errors.push(`${label}: removed frozen enum value(s): ${removedTopEnum.join(", ")}`);
  }

  for (const [propName, frozenProp] of Object.entries(frozen.properties)) {
    const curProp = current.properties[propName];
    if (!curProp) {
      errors.push(`${label}: removed frozen property '${propName}'`);
      continue;
    }
    const missingTypes = frozenProp.types.filter((t) => !curProp.types.includes(t));
    if (missingTypes.length > 0) {
      errors.push(`${label}.${propName}: narrowed frozen type(s), missing ${missingTypes.join(", ")}`);
    }
    const removedEnum = (frozenProp.enum ?? []).filter((v) => !(curProp.enum ?? []).includes(v));
    if (removedEnum.length > 0) {
      errors.push(`${label}.${propName}: removed frozen enum value(s): ${removedEnum.join(", ")}`);
    }
  }
  return errors;
}

describe("@steerable/agent-protocol 1.0.0 contract freeze", () => {
  const baseline = JSON.parse(
    fs.readFileSync(BASELINE_PATH, "utf8"),
  ) as ProtocolFreezeBaseline;

  it("exports PROTOCOL_CONTRACT_VERSION = 1.0.0 and runtime protocol utilities", () => {
    expect(protocol.PROTOCOL_CONTRACT_VERSION).toBe("1.0.0");
    expect(baseline.contractVersion).toBe("1.0.0");
    expect(typeof protocol.classifyErrorMessage).toBe("function");
    expect(typeof protocol.splitMessageWithProposedPlans).toBe("function");
  });

  it("preserves every frozen schema, property, required set, and enum variant without breaking drift", () => {
    const schemaTitles = Object.keys(baseline.schemas);
    expect(schemaTitles.length).toBeGreaterThanOrEqual(30);

    for (const [title, frozen] of Object.entries(baseline.schemas)) {
      const schemaPath = path.join(REPO_ROOT, frozen.path);
      expect(fs.existsSync(schemaPath), `missing schema ${frozen.path}`).toBe(true);
      const raw = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
      expect(raw.$id).toBe(frozen.id);
      expect(raw.title).toBe(title);

      const rootErrors = diffObjectShapeAgainstFreeze(
        title,
        frozen.root,
        extractObjectShape(raw),
      );
      expect(rootErrors).toEqual([]);

      const defsRaw = (raw.$defs ?? raw.definitions ?? {}) as Record<string, unknown>;
      for (const [defName, frozenDef] of Object.entries(frozen.defs)) {
        const defNode = defsRaw[defName];
        expect(defNode, `${title}.$defs.${defName} missing`).toBeTruthy();
        const defErrors = diffObjectShapeAgainstFreeze(
          `${title}.$defs.${defName}`,
          frozenDef,
          extractObjectShape(defNode as Record<string, unknown>),
        );
        expect(defErrors).toEqual([]);
      }
    }
  });

  it("validates all block payload fixtures against frozen required fields and detects breaking mutations", () => {
    const fixturesDir = path.join(SPEC_DIR, "blocks", "fixtures");
    const fixtureFiles = fs.readdirSync(fixturesDir).filter((f) => f.endsWith(".json"));
    expect(fixtureFiles.length).toBeGreaterThan(0);

    for (const file of fixtureFiles) {
      const title = path.basename(file, ".json");
      const frozen = baseline.schemas[title];
      expect(frozen, `fixture ${file} has matching frozen schema`).toBeTruthy();
      const payload = JSON.parse(
        fs.readFileSync(path.join(fixturesDir, file), "utf8"),
      ) as Record<string, unknown>;
      for (const reqKey of frozen.root.required) {
        expect(payload, `${file} must carry required field '${reqKey}'`).toHaveProperty(reqKey);
      }
    }

    // Negative check: verify breaking changes are caught loudly
    const sample = baseline.schemas.ToolResult.root;
    expect(
      diffObjectShapeAgainstFreeze("ToolResult", sample, {
        ...sample,
        required: [...sample.required, "newMandatoryWireField"],
      })[0],
    ).toContain("added breaking required field");

    const firstProp = Object.keys(sample.properties)[0]!;
    const { [firstProp]: _dropped, ...remainingProps } = sample.properties;
    expect(
      diffObjectShapeAgainstFreeze("ToolResult", sample, {
        ...sample,
        properties: remainingProps,
      })[0],
    ).toContain(`removed frozen property '${firstProp}'`);
  });
});
