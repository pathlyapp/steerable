/**
 * Client-side capability slot registry & pure reference helpers (Phase 30).
 *
 * Keeps provider credentials cleanly separated from capability routing slots
 * (chat, image_gen, helper, and future capabilities) without coupling UI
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
    kind: 'helper',
    titleKey: 'Helper model',
    subtitleKey: 'Titles, routing, and background summaries',
  },
];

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
    doc.capabilities?.helper?.mode === 'custom' &&
    doc.capabilities.helper.connectionId === connectionId
  ) {
    refs.push('helper');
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
    doc.capabilities?.helper?.mode === 'custom' &&
    doc.capabilities.helper.connectionId === connection.id
  ) {
    badges.push({ kind: 'helper' });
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
    nextCaps?.helper?.mode === 'custom' &&
    nextCaps.helper.connectionId === connectionId
  ) {
    nextCaps.helper = { mode: 'follow_chat' };
  }
  const hasDefault = remaining.some((c) => c.id === doc.defaultConnectionId && c.enabled);
  const nextDefault = hasDefault
    ? doc.defaultConnectionId
    : remaining.find((c) => c.enabled)?.id ?? remaining[0]?.id ?? doc.defaultConnectionId;
  return {
    ...doc,
    defaultConnectionId: nextDefault,
    connections: remaining,
    ...(nextCaps && Object.keys(nextCaps).length > 0 ? { capabilities: nextCaps } : { capabilities: undefined }),
  };
}
