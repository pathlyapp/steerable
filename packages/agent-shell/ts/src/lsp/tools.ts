/**
 * Read-only deferred LSP host tool schemas and dispatcher (Phase 23 R5).
 */

import fs from 'node:fs/promises';
import type { ToolSchema } from '../tool-router.js';
import type { LspManager, LspReadScope } from './manager.js';

export const LSP_DIAGNOSTICS_TOOL_NAME = 'lsp_diagnostics';
export const LSP_DEFINITION_TOOL_NAME = 'lsp_definition';
export const LSP_REFERENCES_TOOL_NAME = 'lsp_references';
export const LSP_HOVER_TOOL_NAME = 'lsp_hover';
export const LSP_DOCUMENT_SYMBOLS_TOOL_NAME = 'lsp_document_symbols';

export const LSP_TOOL_NAMES = [
  LSP_DIAGNOSTICS_TOOL_NAME,
  LSP_DEFINITION_TOOL_NAME,
  LSP_REFERENCES_TOOL_NAME,
  LSP_HOVER_TOOL_NAME,
  LSP_DOCUMENT_SYMBOLS_TOOL_NAME,
] as const;

export type LspToolName = (typeof LSP_TOOL_NAMES)[number];

const POSITION_PROPERTIES = {
  path: {
    type: 'string',
    description: 'File path (absolute or relative to the project root).',
  },
  line: {
    type: 'integer',
    minimum: 1,
    description: '1-based line number of the target symbol.',
  },
  character: {
    type: 'integer',
    minimum: 1,
    description: '1-based column offset of the target symbol.',
  },
} as const;

export const LSP_TOOL_SCHEMAS: readonly ToolSchema[] = [
  {
    name: LSP_DIAGNOSTICS_TOOL_NAME,
    description:
      'Query the local Language Server (TypeScript/JavaScript, Python, or Rust) for compiler and type diagnostics on a source file without running a full build.',
    mode: 'read',
    exposure: 'deferred',
    inputSchema: {
      type: 'object',
      properties: {
        path: POSITION_PROPERTIES.path,
        severity: {
          type: 'string',
          enum: ['error', 'warning', 'all'],
          description: 'Filter returned diagnostics by minimum severity (default "all").',
        },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum diagnostics to return (default 50, ceiling 200).',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: LSP_DEFINITION_TOOL_NAME,
    description:
      'Jump to the definition location(s) of the symbol at a 1-based (line, character) position using the local Language Server.',
    mode: 'read',
    exposure: 'deferred',
    inputSchema: {
      type: 'object',
      properties: { ...POSITION_PROPERTIES },
      required: ['path', 'line', 'character'],
      additionalProperties: false,
    },
  },
  {
    name: LSP_REFERENCES_TOOL_NAME,
    description:
      'Find workspace references to the symbol at a 1-based (line, character) position using the local Language Server.',
    mode: 'read',
    exposure: 'deferred',
    inputSchema: {
      type: 'object',
      properties: {
        ...POSITION_PROPERTIES,
        include_declaration: {
          type: 'boolean',
          description: 'Include the symbol declaration itself (default true).',
        },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum references to return (default 50, ceiling 200).',
        },
      },
      required: ['path', 'line', 'character'],
      additionalProperties: false,
    },
  },
  {
    name: LSP_HOVER_TOOL_NAME,
    description:
      'Inspect the resolved type signature and documentation for the symbol at a 1-based (line, character) position using the local Language Server.',
    mode: 'read',
    exposure: 'deferred',
    inputSchema: {
      type: 'object',
      properties: { ...POSITION_PROPERTIES },
      required: ['path', 'line', 'character'],
      additionalProperties: false,
    },
  },
  {
    name: LSP_DOCUMENT_SYMBOLS_TOOL_NAME,
    description:
      'List functions, classes, types, methods, and constants defined in a source file with 1-based line ranges via the local Language Server.',
    mode: 'read',
    exposure: 'deferred',
    inputSchema: {
      type: 'object',
      properties: {
        path: POSITION_PROPERTIES.path,
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum symbols to return (default 200, ceiling 500).',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
];

export function isLspToolName(name: string): name is LspToolName {
  return (LSP_TOOL_NAMES as readonly string[]).includes(name);
}

function parsePositiveInt(value: unknown, fallback: number, ceiling?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const floored = Math.max(1, Math.floor(value));
  return ceiling !== undefined ? Math.min(ceiling, floored) : floored;
}

export async function executeLspTool(
  toolName: LspToolName,
  args: Record<string, unknown>,
  manager: LspManager,
  scope: LspReadScope,
): Promise<Record<string, unknown>> {
  const rawPath = typeof args.path === 'string' ? args.path : '';
  const target = manager.resolveTargetFile(rawPath, scope);
  if (!target.ok) {
    return {
      success: false,
      code: target.code,
      error: target.error,
      needsFollowup: true,
    };
  }

  try {
    const st = await fs.stat(target.filePath);
    if (!st.isFile()) {
      return {
        success: false,
        code: 'NOT_A_FILE',
        error: `Path is not a file: ${target.filePath}`,
        needsFollowup: true,
      };
    }
  } catch {
    return {
      success: false,
      code: 'FILE_NOT_FOUND',
      error: `File does not exist: ${target.filePath}`,
      needsFollowup: true,
    };
  }

  const acquired = await manager.getOrStartClient(target.workspaceRoot, target.language.group);
  if (!acquired.ok) {
    return {
      success: false,
      code: acquired.code,
      languageId: target.language.languageId,
      error: acquired.error,
      ...(acquired.installHint ? { installHint: acquired.installHint } : {}),
    };
  }

  const { client } = acquired;
  const languageId = target.language.languageId;

  try {
    switch (toolName) {
      case LSP_DIAGNOSTICS_TOOL_NAME: {
        const all = await client.getDiagnostics(target.filePath, languageId);
        const filter = args.severity === 'error' || args.severity === 'warning' ? args.severity : 'all';
        const filtered = all.filter((d) => {
          if (filter === 'error') return d.severity === 'error';
          if (filter === 'warning') return d.severity === 'error' || d.severity === 'warning';
          return true;
        });
        const cap = parsePositiveInt(args.max_results, 50, 200);
        return {
          success: true,
          server: client.server.serverName,
          languageId,
          path: target.filePath,
          total: filtered.length,
          errorCount: all.filter((d) => d.severity === 'error').length,
          warningCount: all.filter((d) => d.severity === 'warning').length,
          diagnostics: filtered.slice(0, cap),
          truncated: filtered.length > cap,
        };
      }

      case LSP_DEFINITION_TOOL_NAME: {
        const line = parsePositiveInt(args.line, 1);
        const character = parsePositiveInt(args.character, 1);
        const locations = await client.getDefinition(target.filePath, languageId, line, character);
        const enriched = await manager.enrichLocationsWithPreview(locations, scope, 30);
        return {
          success: true,
          server: client.server.serverName,
          languageId,
          locations: enriched,
          total: locations.length,
        };
      }

      case LSP_REFERENCES_TOOL_NAME: {
        const line = parsePositiveInt(args.line, 1);
        const character = parsePositiveInt(args.character, 1);
        const includeDecl = args.include_declaration !== false;
        const cap = parsePositiveInt(args.max_results, 50, 200);
        const locations = await client.getReferences(
          target.filePath,
          languageId,
          line,
          character,
          includeDecl,
        );
        const enriched = await manager.enrichLocationsWithPreview(locations, scope, cap);
        return {
          success: true,
          server: client.server.serverName,
          languageId,
          locations: enriched,
          total: locations.length,
          truncated: locations.length > cap,
        };
      }

      case LSP_HOVER_TOOL_NAME: {
        const line = parsePositiveInt(args.line, 1);
        const character = parsePositiveInt(args.character, 1);
        const hover = await client.getHover(target.filePath, languageId, line, character);
        return {
          success: true,
          server: client.server.serverName,
          languageId,
          found: hover !== null,
          contents: hover?.contents ?? null,
          ...(hover?.range ? { range: hover.range } : {}),
        };
      }

      case LSP_DOCUMENT_SYMBOLS_TOOL_NAME: {
        const cap = parsePositiveInt(args.max_results, 200, 500);
        const symbols = await client.getDocumentSymbols(target.filePath, languageId, cap);
        return {
          success: true,
          server: client.server.serverName,
          languageId,
          symbols,
          total: symbols.length,
        };
      }
    }
  } catch (err) {
    return {
      success: false,
      code: 'LSP_REQUEST_FAILED',
      server: client.server.serverName,
      languageId,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
