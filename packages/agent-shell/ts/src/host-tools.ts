/**
 * 宿主工具族：产品声明引入哪些工具，服务端按同一份配置钳死围栏 / 路由 / 工具面。
 * 渲染层只投影 chrome；缺省（中性 shell、未声明的族）全开，兼容存量产品。
 */

export const HOST_TOOL_FAMILY_IDS = [
  'terminal',
  'local-fs',
  'projects',
  'background-tasks',
  'mcp',
  'web',
  'plugins',
] as const;

export type HostToolFamilyId = (typeof HOST_TOOL_FAMILY_IDS)[number];

export interface HostToolFamilySurface {
  /** 模型可见工具 + 围栏 / 服务端能力。 */
  capability: boolean;
  /** 用户入口：按钮、菜单、项目分组、点路径打开、可见 PTY。会话附件跟 capability 走。 */
  chrome: boolean;
}

/** 产品声明：`true` 两边开，`false` 两边关，对象可拆 chrome / capability。 */
export type HostToolsConfig = Partial<
  Record<HostToolFamilyId, boolean | { capability?: boolean; chrome?: boolean }>
>;

export type ResolvedHostTools = Record<HostToolFamilyId, HostToolFamilySurface>;

export type ApprovalMode = 'host' | 'off';

export const CHAT_MODE_IDS = ['agent', 'plan'] as const;

export type ChatModeId = (typeof CHAT_MODE_IDS)[number];

const DEFAULT_CHAT_MODES: ChatModeId[] = ['agent', 'plan'];

/** 产品声明的对话模式。缺省 Agent + Plan；空/非法回落 Agent。 */
export function resolveChatModes(value?: unknown): ChatModeId[] {
  if (!Array.isArray(value)) return [...DEFAULT_CHAT_MODES];
  const allowed = CHAT_MODE_IDS.filter((id) => value.includes(id));
  return allowed.length > 0 ? allowed : ['agent'];
}

export function clampChatMode(
  requested: unknown,
  modes: readonly ChatModeId[] = resolveChatModes(),
): ChatModeId {
  return requested === 'plan' && modes.includes('plan') ? 'plan' : 'agent';
}

/** 设置入口：侧栏页 + 综合设置分段。缺省全开；`false` 只藏入口。 */
export const SETTINGS_ITEM_IDS = [
  'agents',
  'skills',
  'mcp',
  'appearance',
  'llm',
  'web-search',
  'usage',
  'diagnose',
  'security',
  'insights',
  'telemetry',
] as const;

export type SettingsItemId = (typeof SETTINGS_ITEM_IDS)[number];

export const GENERAL_SETTINGS_ITEM_IDS = [
  'appearance',
  'llm',
  'web-search',
  'usage',
  'diagnose',
  'security',
  'insights',
  'telemetry',
] as const;

export type SettingsChromeConfig = Partial<Record<SettingsItemId, boolean>>;

export type ResolvedSettingsChrome = Record<SettingsItemId, boolean>;

function settingsFollowsHostTool(
  id: SettingsItemId,
  tools: ResolvedHostTools,
): boolean {
  if (id === 'skills') return tools.plugins.chrome;
  if (id === 'mcp') return tools.mcp.chrome;
  if (id === 'web-search') return tools.web.chrome;
  return true;
}

/**
 * 产品 `settings`：未声明的项全开。关了的宿主工具族会一并藏对应设置段
 * （skills←plugins、mcp、web-search←web）。
 */
export function resolveSettingsChrome(
  value?: unknown,
  tools: ResolvedHostTools = resolveHostTools(),
): ResolvedSettingsChrome {
  const config =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const out = {} as ResolvedSettingsChrome;
  for (const id of SETTINGS_ITEM_IDS) {
    out[id] = config[id] !== false && settingsFollowsHostTool(id, tools);
  }
  return out;
}

export function hasGeneralSettingsChrome(
  chrome: ResolvedSettingsChrome = resolveSettingsChrome(),
): boolean {
  return GENERAL_SETTINGS_ITEM_IDS.some((id) => chrome[id]);
}

export const LOCAL_FS_TOOL_NAMES = [
  'local_exec_shell',
  'write_stdin',
  'local_read_file',
  'view_image',
  'local_write_file',
  'local_edit_file',
  'present_files',
  'local_open_path',
  'local_run_snippet',
  'local_list_scripts',
  'local_run_script',
  'grep',
  'glob',
  'pwsh',
  'lsp_diagnostics',
  'lsp_definition',
  'lsp_references',
  'lsp_hover',
  'lsp_document_symbols',
] as const;

const FAMILY_TOOL_PREFIX: Record<HostToolFamilyId, readonly string[]> = {
  terminal: [],
  projects: [],
  'local-fs': LOCAL_FS_TOOL_NAMES,
  'background-tasks': [
    'task_run',
    'task_send',
    'task_status',
    'task_result',
    'worktree_create',
    'worktree_list',
    'worktree_status',
    'worktree_merge',
    'worktree_remove',
    'job_list',
    'job_output',
    'job_kill',
  ],
  mcp: ['mcp_list_tools', 'mcp_tool_exec', 'mcp_list_resources', 'mcp_read_resource'],
  web: ['web_search', 'web_fetch'],
  plugins: ['plugin_list', 'plugin_enable', 'plugin_disable', 'plugin_reload'],
};

const ALL_ON: HostToolFamilySurface = { capability: true, chrome: true };
const ALL_OFF: HostToolFamilySurface = { capability: false, chrome: false };

export function resolveHostToolSurface(
  value: boolean | { capability?: boolean; chrome?: boolean } | undefined,
): HostToolFamilySurface {
  if (value === undefined) return { ...ALL_ON };
  if (value === true) return { ...ALL_ON };
  if (value === false) return { ...ALL_OFF };
  return {
    capability: value.capability !== false,
    chrome: value.chrome === true,
  };
}

/**
 * 对象声明必须显式 `chrome: true` 才开入口。
 * `capability` 缺省为 true——只关入口写成 `{ chrome: false }` 即可。
 */
export function resolveHostTools(config?: HostToolsConfig | null): ResolvedHostTools {
  const out = {} as ResolvedHostTools;
  for (const id of HOST_TOOL_FAMILY_IDS) {
    out[id] = resolveHostToolSurface(config?.[id]);
  }
  return out;
}

export function resolveApprovalMode(value: unknown): ApprovalMode {
  return value === 'off' ? 'off' : 'host';
}

/**
 * 产品 `approval: "off"` 或 STEERABLE_APPROVAL=0 时本轮不挂 host 审批。
 * 环境变量关掉审批层后，破坏性工具由工具路由拒绝。命令行放行用 `--approve allow-all`。
 * 环境变量是调试逃生口；产品字段是装配真源。
 */
export function isApprovalEnabled(input: {
  productApproval?: unknown;
  envApproval?: string;
} = {}): boolean {
  if (input.envApproval === '0') return false;
  return resolveApprovalMode(input.productApproval) === 'host';
}

export function clampExecPolicy(
  requested: unknown,
  tools: ResolvedHostTools = resolveHostTools(),
): 'workspace' | 'full' {
  if (!tools['local-fs'].chrome) return 'workspace';
  return requested === 'full' ? 'full' : 'workspace';
}

export function familyForHostToolName(name: string): HostToolFamilyId | null {
  if (name.startsWith('mcp__')) return 'mcp';
  for (const id of HOST_TOOL_FAMILY_IDS) {
    if (FAMILY_TOOL_PREFIX[id].includes(name)) return id;
  }
  return null;
}

export function isHostToolCapabilityEnabled(
  name: string,
  tools: ResolvedHostTools = resolveHostTools(),
): boolean {
  const family = familyForHostToolName(name);
  return family == null ? true : tools[family].capability;
}

export function isHostRouteAllowed(
  pathname: string,
  tools: ResolvedHostTools = resolveHostTools(),
): boolean {
  if (pathname.startsWith('/host/terminal')) return tools.terminal.chrome;
  // 会话附件：公文关 chrome（不露访达 / 完整权限）仍要上传材料。
  if (pathname === '/host/attachments/save') return tools['local-fs'].capability;
  if (pathname === '/host/local/open-path') return tools['local-fs'].chrome;
  if (pathname.startsWith('/host/local/')) return tools['local-fs'].capability;
  return true;
}

export function sanitizeRightPanelKind(
  kind: string | null | undefined,
  tools: ResolvedHostTools = resolveHostTools(),
): string | null {
  if (!kind) return null;
  if (kind === 'terminal') return tools.terminal.chrome ? 'terminal' : null;
  return kind;
}

/** Electron IPC 通道与 HTTP `/host/*` 用同一套 chrome / capability 规则。 */
export function isHostIpcAllowed(
  channel: string,
  tools: ResolvedHostTools = resolveHostTools(),
): boolean {
  if (channel.startsWith('terminal:')) return tools.terminal.chrome;
  if (channel === 'attachments:save') return tools['local-fs'].capability;
  if (channel === 'local:open-path') return tools['local-fs'].chrome;
  if (channel.startsWith('local:')) return tools['local-fs'].capability;
  return true;
}

/** 本轮是否挂 host 审批对象；关掉时返回 undefined（sidecar 不弹询问）。 */
export function buildHostApproval(input: {
  productApproval?: unknown;
  envApproval?: string;
  storePath: string;
  policyPath?: string;
  timeoutMs?: number;
}): { mode: 'host'; timeoutMs?: number; storePath: string; policyPath?: string } | undefined {
  if (!isApprovalEnabled(input)) return undefined;
  // No default timer: the card stays until the user allows or denies.
  // An explicit timeoutMs still fails closed as timed_out.
  return {
    mode: 'host',
    ...(input.timeoutMs != null ? { timeoutMs: input.timeoutMs } : {}),
    storePath: input.storePath,
    ...(input.policyPath ? { policyPath: input.policyPath } : {}),
  };
}
