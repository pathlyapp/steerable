import {
  ORCHESTRATION_MAX_DEPTH_RANGE,
  ORCHESTRATION_MAX_PARALLEL_RANGE,
  useOrchestrationLimits,
} from '@/lib/orchestration-settings';
import { t } from '@/i18n';
import { SettingRow, SettingSection, SettingSwitch } from './primitives';

/**
 * OrchestrationSettingsPanel — 多智能体协同编排设置面板（Codex 式细分割线行）。
 * 默认开启。开关、深度与并发实时持久化，并随 `metadata.orchestration` 下发给后续回合。
 */
export function OrchestrationSettingsPanel() {
  const [setting, update] = useOrchestrationLimits();
  const enabled = setting.enabled;

  return (
    <div data-testid="orchestration-settings-panel">
      <SettingSection title={t('Orchestration')}>
        <SettingRow
          title={t('Multi-agent orchestration (Fork-Join)')}
          description={t(
            'Let the main agent spawn subtasks (agent_spawn) to reason in parallel, and show a flow chart and live progress board above the input box.',
          )}
          control={
            <SettingSwitch
              checked={enabled}
              onChange={(next) => update({ enabled: next })}
              label={t('Multi-agent orchestration toggle')}
              testId="orchestration-toggle"
            />
          }
        />

        <SettingRow
          title={t('Max depth')}
          description={
            <>
              <span>
                {t('{min}–{max}; above 1 lets sub-agents spawn their own.', {
                  min: ORCHESTRATION_MAX_DEPTH_RANGE.min,
                  max: ORCHESTRATION_MAX_DEPTH_RANGE.max,
                })}
              </span>
              {enabled && setting.maxDepth > 1 ? (
                <span className="mt-0.5 block text-[0.6875rem] text-amber-700 dark:text-amber-300">
                  {t(
                    'Allowing children to spawn further sub-agents raises token use and unpredictability with every extra layer.',
                  )}
                </span>
              ) : null}
            </>
          }
          control={
            <select
              value={setting.maxDepth}
              disabled={!enabled}
              aria-label={t('Max depth')}
              onChange={(event) => update({ maxDepth: Number(event.target.value) })}
              className="h-7 min-w-[4.5rem] rounded-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground disabled:cursor-not-allowed disabled:opacity-50"
              data-testid="orchestration-max-depth"
            >
              {rangeOptions(ORCHESTRATION_MAX_DEPTH_RANGE).map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          }
        />

        <SettingRow
          title={t('Max parallel')}
          description={t('{min}–{max}; how many sub-agents run at once.', {
            min: ORCHESTRATION_MAX_PARALLEL_RANGE.min,
            max: ORCHESTRATION_MAX_PARALLEL_RANGE.max,
          })}
          control={
            <select
              value={setting.maxParallel}
              disabled={!enabled}
              aria-label={t('Max parallel')}
              onChange={(event) => update({ maxParallel: Number(event.target.value) })}
              className="h-7 min-w-[4.5rem] rounded-md border border-agent-border bg-agent-canvas px-2 text-xs text-agent-foreground disabled:cursor-not-allowed disabled:opacity-50"
              data-testid="orchestration-max-parallel"
            >
              {rangeOptions(ORCHESTRATION_MAX_PARALLEL_RANGE).map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          }
        />
      </SettingSection>
    </div>
  );
}

function rangeOptions(range: { min: number; max: number }): number[] {
  return Array.from({ length: range.max - range.min + 1 }, (_, i) => range.min + i);
}

export default OrchestrationSettingsPanel;
