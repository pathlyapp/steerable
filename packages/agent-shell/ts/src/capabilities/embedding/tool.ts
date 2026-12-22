import {
  resolveEmbeddingBinding,
  type LlmSettingsDocument,
} from '../../storage/llm-settings.js';
import type { ToolSchema } from '../../tool-router.js';
import {
  cosineSimilarity,
  EmbeddingService,
  MAX_EMBEDDING_BATCH_SIZE,
} from './service.js';

export const EMBED_TEXT_TOOL_NAME = 'embed_text';

export const EMBED_TEXT_TOOL_SCHEMA: ToolSchema = {
  name: EMBED_TEXT_TOOL_NAME,
  description:
    'Compute dense vector embeddings for 1-64 text passages using the configured Embedding capability slot. ' +
    'Optionally pass `query` to rank the passages by cosine similarity without writing ad-hoc vector math.',
  mode: 'read',
  exposure: 'deferred',
  inputSchema: {
    type: 'object',
    properties: {
      texts: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_EMBEDDING_BATCH_SIZE,
        items: { type: 'string' },
        description: 'Text passages (1-64) to embed.',
      },
      query: {
        type: 'string',
        description: 'Optional query text; when provided, returns passages ranked by cosine similarity.',
      },
      includeVectors: {
        type: 'boolean',
        description: 'Include full float vectors in the tool result (defaults to true when query is omitted, false when ranking against query).',
      },
    },
    required: ['texts'],
    additionalProperties: false,
  },
};

export interface ExecuteEmbedTextOptions {
  readonly document: LlmSettingsDocument | null | undefined;
  readonly service: EmbeddingService;
  readonly signal?: AbortSignal;
}

export async function executeEmbedTextTool(
  args: Record<string, unknown>,
  options: ExecuteEmbedTextOptions,
): Promise<Record<string, unknown>> {
  const resolved = resolveEmbeddingBinding(options.document);
  if (!resolved) {
    return {
      success: false,
      code: 'CAPABILITY_NOT_CONFIGURED',
      capability: 'embedding',
      error:
        'Embedding capability is not configured. Enable the embedding capability slot in Settings -> Model services.',
    };
  }

  const rawTexts = Array.isArray(args.texts)
    ? args.texts.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];
  if (rawTexts.length === 0) {
    return {
      success: false,
      error: 'texts (non-empty array of strings) is required for embed_text',
      needsFollowup: true,
    };
  }

  const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : null;
  const maxTexts = query ? MAX_EMBEDDING_BATCH_SIZE - 1 : MAX_EMBEDDING_BATCH_SIZE;
  const texts = rawTexts.slice(0, maxTexts);
  const allInputs = query ? [query, ...texts] : texts;

  try {
    const result = await options.service.embed({
      connection: resolved.connection,
      model: resolved.binding.model,
      protocol: resolved.binding.protocol,
      dimensions: resolved.binding.dimensions,
      inputs: allInputs,
      signal: options.signal,
    });

    const includeVectors =
      typeof args.includeVectors === 'boolean' ? args.includeVectors : query === null;

    if (query !== null) {
      const [queryVec, ...docVecs] = result.vectors;
      const rankings = docVecs
        .map((vec, index) => ({
          index,
          text: texts[index],
          score: Number(cosineSimilarity(queryVec, vec).toFixed(6)),
        }))
        .sort((a, b) => b.score - a.score);
      return {
        success: true,
        dimensions: result.dimensions,
        model: result.model,
        protocol: result.protocol,
        durationMs: result.durationMs,
        rankings,
        ...(includeVectors ? { queryVector: queryVec, vectors: docVecs } : {}),
      };
    }

    return {
      success: true,
      dimensions: result.dimensions,
      count: result.vectors.length,
      model: result.model,
      protocol: result.protocol,
      durationMs: result.durationMs,
      ...(includeVectors ? { vectors: result.vectors } : {}),
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      needsFollowup: true,
    };
  }
}
