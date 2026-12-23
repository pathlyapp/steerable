/**
 * Failed-turn presentation: what to say and what to offer, per failure kind.
 *
 * The backend classifies every provider failure (`LLMError.kind`) and records
 * it with the turn. Matching on that field — never on the message text — keeps
 * the copy stable while error strings change, and keeps untranslated exception
 * names out of the headline. The message itself belongs in the details
 * disclosure, which is for whoever reads it: the user reporting a problem and
 * the person on support.
 *
 * The vocabulary and the metadata reader live in `@steerable/agent-protocol` so
 * the command line classifies a failure exactly as this card does.
 */

import { readTurnFailureDetail, readTurnFailureKind, type TurnFailureDetail, type TurnFailureKind } from '@steerable/agent-protocol';
import { t } from '@/i18n';

export type FailureKind = TurnFailureKind;
export type { TurnFailureDetail };

export { readTurnFailureDetail, readTurnFailureKind };

/** One action a failed turn can offer. */
export type FailureAction =
  | { kind: 'retry' }
  | { kind: 'compact-and-retry' }
  | { kind: 'network-diagnostics' }
  | { kind: 'open-model-settings' }
  | { kind: 'open-license-settings' }
  | { kind: 'new-chat' };

/** Everything the card renders, derived from one failure. */
export interface FailurePresentation {
  title: string;
  body: string;
  /** The primary action: the most likely thing to fix this failure. */
  primary: FailureAction;
  secondary: FailureAction[];
  /** True when the details disclosure carries a classified cause. */
  classified: boolean;
}

/**
 * Narrows an unknown metadata value to a failure kind.
 *
 * Returns undefined for anything unrecognized — an older sidecar that sent
 * nothing, a value from a newer one, a corrupted record. The caller then shows
 * the generic card with the raw message, which is still actionable when the
 * only remedy is reporting it.
 */
export const readFailureKind = readTurnFailureKind;

/**
 * Copy and actions for one failure.
 *
 * The primary action is the one most likely to make the next attempt work:
 * a rejected key needs settings, an over-long conversation needs a fresh one,
 * and everything else is worth retrying once the cause clears. Actions whose
 * handler is unavailable at render time (`available`) are dropped by the card,
 * so this function can describe the ideal set without knowing the shell.
 */
export function failurePresentation(
  detail: TurnFailureDetail | undefined,
  options: { completedSteps?: number; canContinue?: boolean } = {},
): FailurePresentation {
  const steps = options.completedSteps ?? 0;
  const canContinue = options.canContinue ?? true;
  const attempts = detail?.attempts;
  const retried =
    typeof attempts === 'number' && attempts > 1
      ? t('Retried {count} times. ', { count: attempts - 1 })
      : '';
  switch (detail?.kind) {
    case 'transport': {
      const next = !canContinue
        ? ''
        : steps > 0
          ? t(
              "When your network is back, select Continue. The {count} completed steps won't run again.",
              { count: steps },
            )
          : t('When your network is back, select Continue.');
      return {
        title: t("Can't reach the model service right now"),
        body: (t('The connection kept dropping. ') + retried + next).trim(),
        primary: { kind: 'retry' },
        secondary: [{ kind: 'network-diagnostics' }],
        classified: true,
      };
    }
    case 'auth':
      return {
        title: t('The model service rejected the API key'),
        body: canContinue
          ? t('Check the API key in settings, then select Continue.')
          : t('Check the API key in settings.'),
        primary: { kind: 'open-model-settings' },
        secondary: [{ kind: 'retry' }],
        classified: true,
      };
    case 'rate_limit':
      return {
        title: t('The model service is limiting requests'),
        body: canContinue
          ? t('Select Continue in a moment.')
          : t('The service asked us to slow down.'),
        primary: { kind: 'retry' },
        secondary: [],
        classified: true,
      };
    case 'server':
      return {
        title: t('The model service had an error'),
        body: canContinue
          ? t('Select Continue in a moment.')
          : t('The service reported its own failure.'),
        primary: { kind: 'retry' },
        secondary: [],
        classified: true,
      };
    case 'context_overflow':
      return {
        title: t('This conversation is too long for the model'),
        body: canContinue
          ? t('Compact earlier messages to free up space and continue, or start a new chat.')
          : t('The request exceeds the model window.'),
        primary: { kind: 'compact-and-retry' },
        secondary: [{ kind: 'new-chat' }, { kind: 'retry' }],
        classified: true,
      };
    case 'license':
      return {
        title: t('Enterprise license expired or invalid'),
        body: t(
          'New AI turns are paused until an administrator updates the license. Your chat history, files, and exports remain fully accessible.',
        ),
        primary: { kind: 'open-license-settings' },
        secondary: [],
        classified: true,
      };
    case 'empty_model_turn':
      return {
        title: t('The model returned no actionable response'),
        body: canContinue
          ? t('The model produced no tool call and no final answer. Select Continue to try this turn again.')
          : t('The model produced no tool call and no final answer.'),
        primary: { kind: 'retry' },
        secondary: [],
        classified: true,
      };
    case 'provider_empty_stream':
      return {
        title: t('The model service returned an empty response'),
        body: canContinue
          ? t('The service ended the response without usable text or a tool call. Select Continue to try again.')
          : t('The model service ended the response without usable output.'),
        primary: { kind: 'retry' },
        secondary: [],
        classified: true,
      };
    case 'provider_tool_call_normalization':
      return {
        title: t('The model returned an unusable tool call'),
        body: canContinue
          ? t(
              'The provider emitted a raw tool call that failed normalization. Select Continue to retry, or switch to a model with standard tool-call support.',
            )
          : t('The provider emitted a raw tool call that failed normalization.'),
        primary: { kind: 'retry' },
        secondary: [{ kind: 'open-model-settings' }],
        classified: true,
      };
    case 'tool_execution':
      return {
        title: t('Tool execution failed'),
        body: canContinue
          ? t('Tools failed repeatedly during this turn. Check the diagnostic details, then select Continue.')
          : t('Repeated tool execution errors stopped the turn.'),
        primary: { kind: 'retry' },
        secondary: [],
        classified: true,
      };
    case 'invalid_request':
      return {
        title: t('The model service rejected this request'),
        body: canContinue
          ? t('Select Continue to try again, or copy the diagnostic info to report it.')
          : t('Open Details to view or copy diagnostic info.'),
        primary: { kind: 'retry' },
        secondary: [],
        classified: true,
      };
    default:
      return {
        title: t('Reply failed'),
        body: canContinue
          ? t('Select Continue to try again, or copy the diagnostic info to report it.')
          : t('Open Details to view or copy diagnostic info.'),
        primary: { kind: 'retry' },
        secondary: [],
        classified: false,
      };
  }
}

/** One-line collapsed summary for a failure or budget pause that was later continued. */
export function continuedFailureLabel(
  detail: TurnFailureDetail | undefined,
  options: { budgetExhausted?: boolean } = {},
): string {
  if (options.budgetExhausted) {
    return t('Execution paused here. Continued.');
  }
  switch (detail?.kind) {
    case 'transport':
      return t('Connection failed here. Continued.');
    case 'auth':
      return t('API key rejected here. Continued.');
    case 'rate_limit':
      return t('Rate limited here. Continued.');
    case 'context_overflow':
      return t('Context limit reached here. Continued.');
    case 'tool_execution':
      return t('Tool execution failed here. Continued.');
    default:
      return t('Reply failed here. Continued.');
  }
}

/** Reads the persisted failure block, dropping fields of the wrong type. */
export const readFailureDetail = readTurnFailureDetail;
