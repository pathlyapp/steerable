/**
 * Extensible model capability registry (Phase 30 / R3).
 *
 * Adding a new model capability (TTS, ASR, video generation, embeddings) only
 * requires registering its descriptor here and pairing it with a protocol
 * adapter — settings layout, persistence, and routing require zero structural
 * rewrites.
 */

import type { CapabilityKind } from '../storage/llm-settings.js';

export interface CapabilityDescriptor {
  readonly kind: CapabilityKind;
  readonly label: string;
  readonly description: string;
  readonly supportsTest: boolean;
}

export const BUILTIN_CAPABILITY_DESCRIPTORS: readonly CapabilityDescriptor[] = [
  {
    kind: 'chat',
    label: 'Chat (default)',
    description: 'Primary conversational model and available chat picker providers.',
    supportsTest: false,
  },
  {
    kind: 'image_gen',
    label: 'Image generation',
    description: 'Allow Agent to generate and edit images during chat.',
    supportsTest: true,
  },
  {
    kind: 'vision',
    label: 'Visual inspection',
    description: 'Multimodal layout and visual deliverable quality inspection.',
    supportsTest: true,
  },
  {
    kind: 'helper',
    label: 'Helper model',
    description: 'Titles, routing, and background summaries.',
    supportsTest: false,
  },
  {
    kind: 'embedding',
    label: 'Text embeddings',
    description: 'Semantic vector embeddings for retrieval, ranking, and clustering.',
    supportsTest: true,
  },
  {
    kind: 'asr',
    label: 'Speech recognition (ASR)',
    description: 'Transcribe local audio files into structured text.',
    supportsTest: true,
  },
  {
    kind: 'tts',
    label: 'Speech synthesis (TTS)',
    description: 'Synthesize natural speech audio files from text.',
    supportsTest: true,
  },
];

export class CapabilityRegistry {
  private readonly descriptors = new Map<CapabilityKind, CapabilityDescriptor>();

  constructor(initial: readonly CapabilityDescriptor[] = BUILTIN_CAPABILITY_DESCRIPTORS) {
    for (const descriptor of initial) {
      this.register(descriptor);
    }
  }

  register(descriptor: CapabilityDescriptor): void {
    this.descriptors.set(descriptor.kind, descriptor);
  }

  get(kind: CapabilityKind): CapabilityDescriptor | undefined {
    return this.descriptors.get(kind);
  }

  list(): CapabilityDescriptor[] {
    return [...this.descriptors.values()];
  }
}

export const defaultCapabilityRegistry = new CapabilityRegistry();
