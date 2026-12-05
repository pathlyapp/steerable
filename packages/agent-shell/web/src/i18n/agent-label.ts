import { t } from './runtime';

/**
 * 内置智能体的界面名按 id 翻译。库里的 name 仍是种子原文，切换语言不改历史行。
 * 用户自建智能体用库里的名字。
 */
const BUILTIN_AGENT_LABELS: Record<string, string> = {
  'local-assistant': 'Computer operator',
  'all-round-assistant': 'Assistant',
};

export function agentLabel(agent: { id: string; name: string }): string {
  const source = BUILTIN_AGENT_LABELS[agent.id];
  return source ? t(source) : agent.name;
}

/** Localize stock descriptions while preserving descriptions edited in the agent catalog. */
export function agentDescription(agent: { id: string; description?: string | null }): string | undefined {
  const description = agent.description?.trim();
  if (agent.id === 'local-assistant' && (!description || description === '默认本地助手，可调用 shell、文件与 MCP 工具。')) {
    return t('Loads skills on demand; focused on local files, terminal commands, and desktop actions.');
  }
  if (agent.id === 'all-round-assistant' && (!description || description === '全能智能体，自动加载全部已安装本地技能和工具，无需限定条件。')) {
    return t('Enables all installed skills at once; suited for multi-skill workflows, research, and writing.');
  }
  return agent.description ?? undefined;
}
