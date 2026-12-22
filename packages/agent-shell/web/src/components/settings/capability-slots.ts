/**
 * Client-side capability slot registry & pure reference helpers (Phase 30).
 *
 * Keeps provider credentials cleanly separated from capability routing slots
 * (chat, image_gen, vision, helper, embedding, asr, tts) without coupling UI
 * tests to server-side modules.
 */

import type {
  CapabilityKind,
  LlmConnection,
  LlmSettingsDocument,
} from '@/lib/local-api';

export interface CapabilitySlotMeta {
  readonly kind: CapabilityKind;
  readonly titleKey: string;
  readonly subtitleKey: string;
}

export const CAPABILITY_SLOT_REGISTRY: readonly CapabilitySlotMeta[] = [
  {
    kind: 'chat',
    titleKey: 'Chat (default)',
    subtitleKey: 'Primary conversational model and chat picker availability.',
  },
  {
    kind: 'image_gen',
    titleKey: 'Image generation',
    subtitleKey: 'Allow Agent to generate and edit images during chat.',
  },
  {
    kind: 'vision',
    titleKey: 'Visual inspection',
    subtitleKey: 'Multimodal layout and visual deliverable quality inspection.',
  },
  {
    kind: 'helper',
    titleKey: 'Helper model',
    subtitleKey: 'Titles, routing, and background summaries',
  },
  {
    kind: 'embedding',
    titleKey: 'Text embeddings',
    subtitleKey: 'Semantic vector embeddings for retrieval, ranking, and clustering.',
  },
  {
    kind: 'asr',
    titleKey: 'Speech recognition (ASR)',
    subtitleKey: 'Transcribe local audio files into structured text.',
  },
  {
    kind: 'tts',
    titleKey: 'Speech synthesis (TTS)',
    subtitleKey: 'Synthesize natural speech audio files from text.',
  },
];

export function capabilitySlotTitleKey(kind: CapabilityKind): string {
  const hit = CAPABILITY_SLOT_REGISTRY.find((entry) => entry.kind === kind);
  return hit ? hit.titleKey : kind;
}

export function findClientCapabilityReferences(
  doc: LlmSettingsDocument,
  connectionId: string,
): CapabilityKind[] {
  const refs: CapabilityKind[] = [];
  if (doc.defaultConnectionId === connectionId) {
    refs.push('chat');
  }
  if (doc.capabilities?.imageGen?.connectionId === connectionId) {
    refs.push('image_gen');
  }
  if (
    (doc.capabilities?.vision?.mode ?? 'follow_chat') === 'custom' &&
    doc.capabilities?.vision?.connectionId === connectionId
  ) {
    refs.push('vision');
  }
  if (
    doc.capabilities?.helper?.mode === 'custom' &&
    doc.capabilities.helper.connectionId === connectionId
  ) {
    refs.push('helper');
  }
  if (doc.capabilities?.embedding?.connectionId === connectionId) {
    refs.push('embedding');
  }
  if (doc.capabilities?.asr?.connectionId === connectionId) {
    refs.push('asr');
  }
  if (doc.capabilities?.tts?.connectionId === connectionId) {
    refs.push('tts');
  }
  return refs;
}

export function connectionRoleLabels(
  doc: LlmSettingsDocument,
  connection: LlmConnection,
): Array<{ kind: CapabilityKind | 'unused'; isDefault?: boolean }> {
  const badges: Array<{ kind: CapabilityKind | 'unused'; isDefault?: boolean }> = [];
  if (connection.id === doc.defaultConnectionId) {
    badges.push({ kind: 'chat', isDefault: true });
  } else if (connection.enabled) {
    badges.push({ kind: 'chat' });
  }
  if (
    doc.capabilities?.imageGen?.enabled &&
    doc.capabilities.imageGen.connectionId === connection.id
  ) {
    badges.push({ kind: 'image_gen' });
  }
  if (
    doc.capabilities?.vision?.enabled &&
    (doc.capabilities.vision.mode ?? 'follow_chat') === 'custom' &&
    doc.capabilities.vision.connectionId === connection.id
  ) {
    badges.push({ kind: 'vision' });
  }
  if (
    doc.capabilities?.helper?.mode === 'custom' &&
    doc.capabilities.helper.connectionId === connection.id
  ) {
    badges.push({ kind: 'helper' });
  }
  if (
    doc.capabilities?.embedding?.enabled &&
    doc.capabilities.embedding.connectionId === connection.id
  ) {
    badges.push({ kind: 'embedding' });
  }
  if (
    doc.capabilities?.asr?.enabled &&
    doc.capabilities.asr.connectionId === connection.id
  ) {
    badges.push({ kind: 'asr' });
  }
  if (
    doc.capabilities?.tts?.enabled &&
    doc.capabilities.tts.connectionId === connection.id
  ) {
    badges.push({ kind: 'tts' });
  }
  if (badges.length === 0) {
    badges.push({ kind: 'unused' });
  }
  return badges;
}

export function removeConnectionWithClientCleanup(
  doc: LlmSettingsDocument,
  connectionId: string,
): LlmSettingsDocument {
  const remaining = doc.connections.filter((c) => c.id !== connectionId);
  const nextCaps = doc.capabilities ? { ...doc.capabilities } : undefined;
  if (nextCaps?.imageGen?.connectionId === connectionId) {
    delete nextCaps.imageGen;
  }
  if (
    (nextCaps?.vision?.mode ?? 'follow_chat') === 'custom' &&
    nextCaps?.vision?.connectionId === connectionId
  ) {
    delete nextCaps.vision;
  }
  if (
    nextCaps?.helper?.mode === 'custom' &&
    nextCaps.helper.connectionId === connectionId
  ) {
    nextCaps.helper = { mode: 'follow_chat' };
  }
  if (nextCaps?.embedding?.connectionId === connectionId) {
    delete nextCaps.embedding;
  }
  if (nextCaps?.asr?.connectionId === connectionId) {
    delete nextCaps.asr;
  }
  if (nextCaps?.tts?.connectionId === connectionId) {
    delete nextCaps.tts;
  }
  const hasDefault = remaining.some((c) => c.id === doc.defaultConnectionId && c.enabled);
  const nextDefault = hasDefault
    ? doc.defaultConnectionId
    : remaining.find((c) => c.enabled)?.id ?? remaining[0]?.id ?? doc.defaultConnectionId;
  return {
    ...doc,
    defaultConnectionId: nextDefault,
    connections: remaining,
    ...(nextCaps && Object.keys(nextCaps).length > 0
      ? { capabilities: nextCaps }
      : { capabilities: undefined }),
  };
}
