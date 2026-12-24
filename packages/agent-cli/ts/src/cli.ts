import { parseArgs } from 'node:util';
import { getBrand } from '@steerable/agent-shell/brand';
import { restoreLogConsole, silenceLogConsole } from '@steerable/agent-shell/log';
import {
  collectPackCliCommands,
  type CliCommandSpec,
} from '@steerable/agent-shell/host/pack-cli';
import { getUserDataDir } from '@steerable/agent-shell/runtime';
import {
  applyHostRuntimeEnv,
  createLocalClient,
  listBusyChatIds,
  type AgentClient,
  type LocalClientOptions,
} from '@steerable/agent-client';

import { REQUIRED_NODE_TUI, supportsTui } from './node-version.js';
import { supportedTargetsLine } from '@steerable/agent-runtime';
import { doctorExitCode, logFilePath, renderDoctor, runDoctorChecks, type DoctorContext } from './doctor.js';
import { parseApprovePolicy, resolveApprovalRequest } from './approve.js';
import {
  defaultProjectFs,
  projectStatusLabel,
  protectedTuiMessage,
  resolveProjectRequest,
  type ProjectSpec,
} from './project-binding.js';
import { readFileSync } from 'node:fs';
import { appCommand, chatCommand, childrenCommand, configCommand, hooksCommand, mcpCommand, memoryCommand, scheduleCommand, skillsCommand, type CommandIO } from './commands.js';
import { EXIT_CONFIG, EXIT_INTERRUPTED, EXIT_OK, EXIT_TURN_FAILED, EXIT_USAGE } from './exit-codes.js';
import { appHelp, chatHelp, childrenHelp, configHelp, diagBundleHelp, doctorHelp, hooksHelp, loginHelp, logoutHelp, mcpHelp, memoryHelp, packHelp, preflightHelp, renderCommandName, rootHelp, runHelp, scheduleHelp, siteEvalHelp, skillsHelp, tuiHelp, webHelp } from './help.js';
import { runPackCliCommand } from './pack.js';
import { runPreflightChecks } from './preflight.js';
import { exportDiagBundle } from './diag-bundle.js';
import { runSiteEvalSuite } from './site-eval.js';
import { preflightApiKey } from './credentials.js';
import { loginCommand, logoutCommand, preflightFixes } from './login.js';
import { webCommand } from './web.js';
import { runTurn, type RunRequest } from './run.js';
import { cliText } from './copy.js';

export interface CliOptions {
  argv?: string[];
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdinIsTTY?: boolean;
  createClient?: (options: LocalClientOptions) => Promise<AgentClient>;
  installSignals?: boolean;
  commands?: readonly CliCommandSpec[];
  /** Bin name written in place of `<product>` in help and protected-directory text. */
  commandName?: string;
}

export async function createCli(options: CliOptions = {}): Promise<number> {
  const ownsTerminal = (options.stdout ?? process.stdout) === process.stdout;
  // `all`, not `routine`: the host logs a boot failure at error level with a
  // stack trace, and the CLI reports that failure itself in a form a user can
  // act on. The log file still receives everything.
  const verbose =
    (options.env ?? process.env).STEERABLE_DEBUG === '1' || (options.argv ?? process.argv.slice(2)).includes('--verbose');
  if (ownsTerminal && !verbose) silenceLogConsole('all');
  try {
    return await runCli(options);
  } finally {
    if (ownsTerminal) restoreLogConsole();
  }
}

async function runCli(options: CliOptions): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  let packCommands: CliCommandSpec[];
  try {
    packCommands = collectPackCliCommands(options.commands ?? []);
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_USAGE;
  }
  const argv = options.argv ?? process.argv.slice(2);
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        chat: { type: 'string' },
        approve: { type: 'string' },
        json: { type: 'boolean' },
        'stream-json': { type: 'boolean' },
        cwd: { type: 'string' },
        project: { type: 'string' },
        'no-project': { type: 'boolean', default: false },
        trust: { type: 'boolean', default: false },
        timeout: { type: 'string' },
        'data-dir': { type: 'string' },
        agent: { type: 'string' },
        file: { type: 'string', multiple: true },
        format: { type: 'string' },
        'no-preflight': { type: 'boolean', default: false },
        deep: { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
        port: { type: 'string' },
        once: { type: 'boolean', default: false },
        session: { type: 'string' },
        child: { type: 'string' },
        active: { type: 'boolean', default: false },
        wait: { type: 'boolean', default: false },
        scope: { type: 'string' },
        text: { type: 'string' },
        id: { type: 'string' },
        out: { type: 'string' },
        'signing-key-env': { type: 'string' },
        profile: { type: 'string' },
        manifest: { type: 'string' },
        'require-license': { type: 'boolean', default: false },
        'license-file': { type: 'string' },
        'redact-content': { type: 'boolean' },
        'no-redact-content': { type: 'boolean', default: false },
        suite: { type: 'string' },
        model: { type: 'string' },
        connection: { type: 'string' },
        'base-url': { type: 'string' },
        cron: { type: 'string' },
        delay: { type: 'string' },
        prompt: { type: 'string' },
        target: { type: 'string' },
        timezone: { type: 'string' },
        command: { type: 'string' },
        matcher: { type: 'string' },
        'mcp-server': { type: 'string' },
        'mcp-tool': { type: 'string' },
        url: { type: 'string' },
        oauth: { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n${present(options, rootHelp(packCommands))}\n`);
    return EXIT_USAGE;
  }

  // `--version` answers "which build is this?" — the first thing a user checks
  // after an install or an upgrade, and what a bug report needs.
  if (parsed.values.version === true && !parsed.positionals[0]) {
    stdout.write(`${cliVersion()}\n`);
    return EXIT_OK;
  }

  const command = parsed.positionals[0];
  if (parsed.values.help && !command) {
    stdout.write(`${present(options, rootHelp(packCommands))}\n`);
    return EXIT_OK;
  }
  if (!command) return tuiCommand(parsed, options, stdout, stderr);
  if (command === 'run') return runCommand(parsed, options, stdout, stderr);
  if (command === 'chat') return dispatch(parsed, options, stdout, stderr, present(options, chatHelp()), chatCommand, { startSidecar: false });
  if (command === 'children') return dispatch(parsed, options, stdout, stderr, present(options, childrenHelp()), childrenCommand);
  if (command === 'skills') return dispatch(parsed, options, stdout, stderr, present(options, skillsHelp()), skillsCommand);
  if (command === 'mcp') return dispatch(parsed, options, stdout, stderr, present(options, mcpHelp()), mcpCommand, { startSidecar: false });
  if (command === 'schedule') {
    const startSidecar = parsed.positionals[1] === 'run';
    return dispatch(parsed, options, stdout, stderr, present(options, scheduleHelp()), scheduleCommand, { startSidecar });
  }
  if (command === 'hooks') return dispatch(parsed, options, stdout, stderr, present(options, hooksHelp()), hooksCommand, { startSidecar: false });
  if (command === 'app') return dispatch(parsed, options, stdout, stderr, present(options, appHelp()), appCommand, { startSidecar: false });
  if (command === 'memory') return dispatch(parsed, options, stdout, stderr, present(options, memoryHelp()), memoryCommand, { startSidecar: false });
  if (command === 'pack') {
    if (parsed.values.help && !parsed.positionals[1]) {
      stdout.write(`${present(options, packHelp())}\n`);
      return EXIT_OK;
    }
    return runPackCliCommand({
      subcommand: parsed.positionals[1] ?? '',
      targetDir: parsed.positionals[2] ?? '.',
      packId: typeof parsed.values.id === 'string' ? parsed.values.id : undefined,
      outFile: typeof parsed.values.out === 'string' ? parsed.values.out : undefined,
      signingKeyEnv:
        typeof parsed.values['signing-key-env'] === 'string'
          ? parsed.values['signing-key-env']
          : undefined,
      json: parsed.values.json === true,
      env: options.env ?? process.env,
      stdout,
      stderr,
    });
  }
  if (command === 'preflight') {
    if (parsed.values.help) {
      stdout.write(`${present(options, preflightHelp())}\n`);
      return EXIT_OK;
    }
    const profile = parsed.values.profile === 'desktop' ? 'desktop' : 'server';
    const report = await runPreflightChecks({
      profile,
      manifestPath: typeof parsed.values.manifest === 'string' ? parsed.values.manifest : undefined,
      requireLicense: parsed.values['require-license'] === true,
      licenseFilePath:
        typeof parsed.values['license-file'] === 'string'
          ? parsed.values['license-file']
          : (options.env ?? process.env).STEERABLE_LICENSE_FILE,
    });
    if (parsed.values.json) {
      stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      for (const c of report.checks) {
        stdout.write(`[${c.status.toUpperCase()}] ${c.id}: ${c.detail}\n`);
        if (c.remediation) stdout.write(`  fix: ${c.remediation}\n`);
      }
    }
    return report.ok ? EXIT_OK : EXIT_CONFIG;
  }
  if (command === 'diag-bundle') {
    if (parsed.values.help) {
      stdout.write(`${present(options, diagBundleHelp())}\n`);
      return EXIT_OK;
    }
    const dataDir =
      typeof parsed.values['data-dir'] === 'string'
        ? parsed.values['data-dir']
        : getUserDataDir();
    const outFile =
      typeof parsed.values.out === 'string'
        ? parsed.values.out
        : `steerable-diag-${Date.now()}.tgz`;
    const redactContent = parsed.values['no-redact-content'] !== true;
    const bundle = exportDiagBundle({
      dataDir,
      outFile,
      redactContent,
      licenseFilePath:
        typeof parsed.values['license-file'] === 'string'
          ? parsed.values['license-file']
          : (options.env ?? process.env).STEERABLE_LICENSE_FILE,
    });
    if (parsed.values.json) {
      stdout.write(`${JSON.stringify(bundle)}\n`);
    } else {
      stdout.write(`Exported diagnostic bundle to ${bundle.outFile} (redactContent=${bundle.redactContent})\n`);
    }
    return EXIT_OK;
  }
  if (command === 'site-eval') {
    if (parsed.values.help) {
      stdout.write(`${present(options, siteEvalHelp())}\n`);
      return EXIT_OK;
    }
    const suitePath = typeof parsed.values.suite === 'string' ? parsed.values.suite : '';
    const model = typeof parsed.values.model === 'string' ? parsed.values.model : '';
    if (!suitePath || !model) {
      stderr.write(`--suite and --model are required\n${present(options, siteEvalHelp())}\n`);
      return EXIT_USAGE;
    }
    const baseUrl =
      typeof parsed.values['base-url'] === 'string'
        ? parsed.values['base-url']
        : (options.env ?? process.env).OPENAI_BASE_URL ?? 'http://127.0.0.1:8000/v1';
    const report = await runSiteEvalSuite({
      suitePath,
      model,
      baseUrl,
      outFile: typeof parsed.values.out === 'string' ? parsed.values.out : undefined,
    });
    if (parsed.values.json) {
      stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      stdout.write(
        `site-eval ${report.model}: passed=${report.passedCases}/${report.totalCases} hitRate=${report.toolHitRate} pseudoRecovery=${report.pseudoToolRecoveryRate} promisedRescue=${report.promisedActionRescueRate}\n`,
      );
    }
    return EXIT_OK;
  }
  if (command === 'config') return dispatch(parsed, options, stdout, stderr, present(options, configHelp()), configCommand, { startSidecar: false });
  if (command === 'doctor') return doctorCommand(parsed, options, stdout, stderr);
  if (command === 'tui') return tuiCommand(parsed, options, stdout, stderr);
  if (command === 'web') return webCommandFrom(parsed, options, stdout, stderr);
  if (command === 'login') return credentialCommand(parsed, options, stdout, stderr, 'login');
  if (command === 'logout') return credentialCommand(parsed, options, stdout, stderr, 'logout');
  const pack = packCommands.find((entry) => entry.name === command);
  if (pack) return runPackCommand(pack, parsed, options, stdout, stderr);
  stderr.write(`unknown command: ${command}\n${present(options, rootHelp(packCommands))}\n`);
  return EXIT_USAGE;
}

async function runPackCommand(
  command: CliCommandSpec,
  parsed: ReturnType<typeof parseArgs>,
  options: CliOptions,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Promise<number> {
  if (parsed.values.help) {
    stdout.write(present(options, `<product> ${command.name}\n${command.summary}\n`));
    return EXIT_OK;
  }
  return withClient(parsed, options, async (client) => command.run(parsed.positionals.slice(1), {
    write: (text) => stdout.write(present(options, text)),
    writeError: (text) => stderr.write(present(options, text)),
    request: (method, requestPath, body) => client.request(method, requestPath, body),
  }), stderr);
}

async function runCommand(
  parsed: ReturnType<typeof parseArgs>,
  options: CliOptions,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Promise<number> {
  if (parsed.values.help) {
    stdout.write(`${present(options, runHelp())}\n`);
    return EXIT_OK;
  }
  const policy = parseApprovePolicy(parsed.values.approve as string | undefined);
  if (!policy) {
    stderr.write(`unknown --approve value\n${present(options, runHelp())}\n`);
    return EXIT_USAGE;
  }
  let timeoutMs: number | undefined;
  if (typeof parsed.values.timeout === 'string') {
    const parsedTimeout = parseTimeout(parsed.values.timeout);
    if (parsedTimeout === null) {
      stderr.write(`invalid --timeout\n${present(options, runHelp())}\n`);
      return EXIT_USAGE;
    }
    timeoutMs = parsedTimeout;
  }
  const task = await readTask(parsed.positionals.slice(1), options);
  if (!task.trim()) {
    stderr.write(`missing task\n${present(options, runHelp())}\n`);
    return EXIT_USAGE;
  }
  const request: RunRequest = {
    task: task.trim(),
    ...(typeof parsed.values.chat === 'string' ? { chatId: parsed.values.chat } : {}),
    ...(typeof parsed.values.agent === 'string' ? { agentId: parsed.values.agent } : {}),
    ...(typeof parsed.values.model === 'string' && parsed.values.model.trim()
      ? { model: parsed.values.model.trim() }
      : {}),
    files: (parsed.values.file as string[] | undefined) ?? [],
    policy,
    json: parsed.values.json === true,
    streamJson: parsed.values['stream-json'] === true,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    verbose: parsed.values.verbose === true,
  };
  const requestedConnection =
    typeof parsed.values.connection === 'string' ? parsed.values.connection.trim() : '';
  const spec = projectSpec(parsed);
  if (spec.kind === 'error') {
    stderr.write(`${present(options, spec.message)}\n`);
    return spec.code;
  }
  return withClient(parsed, options, async (client, signal) => {
    const bound = await bindAndTrust(client, parsed, spec, stderr);
    if (typeof bound === 'number') return bound;
    let resolvedConnection: ResolvedCliConnection | null = null;
    if (requestedConnection) {
      const outcome = await resolveCliConnection(client, requestedConnection, stderr);
      if (typeof outcome === 'number') return outcome;
      resolvedConnection = outcome;
    }
    const turnRequest: RunRequest = {
      ...request,
      ...(bound ? { projectId: bound.id } : {}),
      ...(resolvedConnection
        ? {
            connectionId: resolvedConnection.id,
            model: request.model ?? resolvedConnection.model,
          }
        : {}),
    };
    // After binding, before the chat exists: a usage error must win over the
    // credential check, and a missing key must not leave an empty chat behind.
    if (parsed.values['no-preflight'] !== true) {
      const blocked = await preflightGate(
        client,
        turnRequest,
        stdout,
        stderr,
        options,
        resolvedConnection?.settings,
      );
      if (blocked !== null) return blocked;
    }
    return runTurn(client, turnRequest, stdout, stderr, signal);
  });
}

interface ResolvedCliConnection {
  id: string;
  model: string;
  settings: Record<string, unknown>;
}

interface StoredConnectionEntry {
  id?: string;
  label?: string;
  model?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

async function resolveCliConnection(
  client: AgentClient,
  query: string,
  stderr: NodeJS.WritableStream,
): Promise<ResolvedCliConnection | number> {
  const response = await client.request('GET', '/api/v2/local-settings/llm/connections', undefined);
  if (response.status !== 200) {
    stderr.write(`failed to read LLM connections (${response.status})\n`);
    return EXIT_CONFIG;
  }
  const doc = (response.data ?? {}) as { connections?: StoredConnectionEntry[] };
  const connections = Array.isArray(doc.connections) ? doc.connections : [];
  const exact = connections.find((c) => c.id === query);
  const lower = query.toLowerCase();
  const matches = exact
    ? [exact]
    : connections.filter(
        (c) => typeof c.label === 'string' && c.label.trim().toLowerCase() === lower,
      );

  if (matches.length === 0) {
    const enabled = connections
      .filter((c) => c.enabled !== false && c.id)
      .map((c) => (c.label ? `${c.id} (${c.label})` : String(c.id)));
    const hint = enabled.length > 0 ? ` Available: ${enabled.join(', ')}` : '';
    stderr.write(`unknown --connection "${query}".${hint}\n`);
    return EXIT_USAGE;
  }
  if (matches.length > 1) {
    const ids = matches.map((c) => c.id).filter(Boolean).join(', ');
    stderr.write(
      `ambiguous --connection "${query}" matches multiple connections (${ids}); pass an explicit connection id.\n`,
    );
    return EXIT_USAGE;
  }
  const chosen = matches[0];
  if (chosen.enabled === false) {
    stderr.write(
      `connection "${chosen.label || chosen.id}" (${chosen.id}) is disabled; enable it in Settings first.\n`,
    );
    return EXIT_USAGE;
  }
  if (!chosen.id || !chosen.model) {
    stderr.write(`connection "${query}" is missing id or model\n`);
    return EXIT_CONFIG;
  }
  return {
    id: chosen.id,
    model: chosen.model,
    settings: chosen as Record<string, unknown>,
  };
}

/**
 * Blocks a turn that cannot succeed for a configuration reason.
 *
 * The check runs before any model request, so an unconfigured install fails in
 * milliseconds with the exact commands that fix it, instead of after a network
 * round trip with a provider's raw 401.
 *
 * @returns An exit code when the turn must not start, otherwise null.
 */
async function preflightGate(
  client: AgentClient,
  request: RunRequest,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
  options: CliOptions,
  overrideSettings?: Record<string, unknown>,
): Promise<number | null> {
  let settings: Record<string, unknown>;
  if (overrideSettings) {
    settings = overrideSettings;
  } else {
    const response = await client.request('GET', '/api/v2/local-settings/llm', undefined);
    if (response.status !== 200) return null;
    settings = (response.data ?? {}) as Record<string, unknown>;
  }
  const result = preflightApiKey(settings, process.env);
  if (result.ok) return null;
  const fixes = preflightFixes(result.envNames, options.commandName ?? 'steerable-cli');
  if (request.streamJson || request.json) {
    stdout.write(
      `${JSON.stringify({
        type: 'error',
        code: 'missing_api_key',
        message: cliText('preflight.missingKey'),
        provider: settings.provider,
        vendorId: settings.vendorId ?? '',
        env: result.envNames,
        fix: fixes,
      })}\n`,
    );
    return EXIT_CONFIG;
  }
  stderr.write(`${cliText('preflight.missingKey')}\n\n`);
  for (const line of fixes) stderr.write(`  ${line}\n`);
  const provider = String(settings.vendorId ?? settings.provider ?? '');
  stderr.write(`\n${cliText('preflight.currentProvider', { provider, command: options.commandName ?? 'steerable-cli' })}\n`);
  return EXIT_CONFIG;
}

function commandIO(parsed: ReturnType<typeof parseArgs>): CommandIO {
  return {
    positionals: parsed.positionals,
    help: parsed.values.help === true,
    json: parsed.values.json === true,
    ...(typeof parsed.values.format === 'string' ? { format: parsed.values.format } : {}),
    ...(typeof parsed.values.session === 'string' ? { session: parsed.values.session } : {}),
    ...(typeof parsed.values.child === 'string' ? { child: parsed.values.child } : {}),
    active: parsed.values.active === true,
    wait: parsed.values.wait === true,
    ...(typeof parsed.values.scope === 'string' ? { scope: parsed.values.scope } : {}),
    ...(typeof parsed.values.text === 'string' ? { text: parsed.values.text } : {}),
    ...(typeof parsed.values.cron === 'string' ? { cron: parsed.values.cron } : {}),
    ...(typeof parsed.values.delay === 'string' ? { delay: parsed.values.delay } : {}),
    ...(typeof parsed.values.prompt === 'string' ? { prompt: parsed.values.prompt } : {}),
    ...(typeof parsed.values.target === 'string' ? { target: parsed.values.target } : {}),
    ...(typeof parsed.values.chat === 'string' ? { chat: parsed.values.chat } : {}),
    ...(typeof parsed.values.timezone === 'string' ? { timezone: parsed.values.timezone } : {}),
    ...(typeof parsed.values.command === 'string' ? { command: parsed.values.command } : {}),
    ...(typeof parsed.values.matcher === 'string' ? { matcher: parsed.values.matcher } : {}),
    ...(typeof parsed.values['mcp-server'] === 'string'
      ? { mcpServer: parsed.values['mcp-server'] }
      : {}),
    ...(typeof parsed.values['mcp-tool'] === 'string'
      ? { mcpTool: parsed.values['mcp-tool'] }
      : {}),
    ...(typeof parsed.values.url === 'string' ? { url: parsed.values.url } : {}),
    oauth: parsed.values.oauth === true,
  };
}

async function dispatch(
  parsed: ReturnType<typeof parseArgs>,
  options: CliOptions,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
  help: string,
  command: (
    io: CommandIO,
    stdout: NodeJS.WritableStream,
    stderr: NodeJS.WritableStream,
    open: (body: (client: AgentClient) => Promise<number>) => Promise<number>,
    help: string,
  ) => Promise<number>,
  clientOpts?: { startSidecar?: boolean },
): Promise<number> {
  return command(
    commandIO(parsed),
    stdout,
    stderr,
    (body) => withClient(parsed, options, body, stderr, clientOpts?.startSidecar ?? true),
    help,
  );
}

async function tuiCommand(
  parsed: ReturnType<typeof parseArgs>,
  options: CliOptions,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Promise<number> {
  if (parsed.values.help) {
    stdout.write(`${present(options, tuiHelp())}\n`);
    return EXIT_OK;
  }
  // Only the TUI needs the renderer's Node floor; everything else stays
  // importable on the older runtime the rest of the CLI supports.
  if (!supportsTui(process.versions.node)) {
    stderr.write(
      `${cliText('tui.nodeTooOld', {
        required: REQUIRED_NODE_TUI,
        current: process.versions.node.replace(/^v/, ''),
      })}\n`,
    );
    stderr.write(`  ${cliText('tui.nodeTooOldUpgrade')}\n`);
    stderr.write(`  ${cliText('tui.nodeTooOldWorkaround')}\n`);
    return EXIT_CONFIG;
  }
  const approval = resolveApprovalRequest(
    typeof parsed.values.approve === 'string' ? parsed.values.approve : undefined,
    'tui',
  );
  if (!approval) {
    stderr.write(`unknown --approve value\n${present(options, tuiHelp())}\n`);
    return EXIT_USAGE;
  }
  const tty = options.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  if (!tty) {
    stderr.write(`tui needs a terminal. Use run for piped input.\n${present(options, tuiHelp())}\n`);
    return EXIT_USAGE;
  }
  const spec = projectSpec(parsed);
  if (spec.kind === 'error') {
    if (spec.reason === 'protected' && spec.protectedKind) {
      stderr.write(`${present(options, protectedTuiMessage(spec.protectedKind))}\n`);
      stderr.write('q 退出\n');
      await waitForQuit(options.stdin ?? process.stdin);
    } else {
      stderr.write(`${present(options, spec.message)}\n`);
    }
    return spec.code;
  }
  if ((options.stdout ?? process.stdout) === process.stdout) silenceLogConsole('all');
  // Loaded here so a run/chat/config invocation never pulls the renderer in.
  const { runTui } = await import('./tui/run.js');
  return withClient(parsed, options, async (client) => {
    const bound = await bindAndTrust(client, parsed, spec, stderr);
    if (typeof bound === 'number') return bound;
    const env = options.env ?? process.env;
    return runTui({
      client,
      product: getBrand().displayName,
      dataDir: dataDirFrom(parsed, env),
      ...(bound ? { projectId: bound.id, projectLabel: bound.label } : { projectLabel: projectStatusLabel(null) }),
      approvalPolicy: approval,
      runLogin: () =>
        loginCommand({
          request: (method, pathname, body) => client.request(method, pathname, body),
          stdin: options.stdin ?? process.stdin,
          stdout,
          stderr,
          stdinIsTTY: true,
          env,
          dataDir: dataDirFrom(parsed, env),
        }),
    });
  }, stderr);
}

async function doctorCommand(
  parsed: ReturnType<typeof parseArgs>,
  options: CliOptions,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Promise<number> {
  if (parsed.values.help) {
    stdout.write(`${present(options, doctorHelp())}\n`);
    return EXIT_OK;
  }
  const env = options.env ?? process.env;
  const dataDir = dataDirFrom(parsed, env);
  const verbose = parsed.values.verbose === true || env.STEERABLE_DEBUG === '1';
  const logPath = logFilePath(dataDir);
  applyHostRuntimeEnv(dataDir, env);
  let settings: DoctorContext['settings'] = null;
  let settingsError: string | undefined;
  let busyChats: string[] | null = null;
  try {
    busyChats = listBusyChatIds(dataDir);
  } catch {
    busyChats = null;
  }
  // Read settings before the checks so the API-key row can report its source
  // even when the sidecar never starts.
  let client: AgentClient | undefined;
  const openClient = async (): Promise<AgentClient> => {
    if (!client) client = await createClientFor(parsed, options, env);
    return client;
  };
  try {
    const opened = await openClient();
    const response = await opened.request('GET', '/api/v2/local-settings/llm', undefined);
    if (response.status === 200) settings = response.data as DoctorContext['settings'];
    else settingsError = `读不到设置（${response.status}）`;
  } catch (error) {
    settingsError = error instanceof Error ? error.message : String(error);
  }
  const checks = await runDoctorChecks({
    nodeVersion: process.versions.node,
    dataDir,
    logPath,
    settings,
    ...(settingsError ? { settingsError } : {}),
    busyChats,
    deep: parsed.values.deep === true,
    env,
    bootSidecar: async () => {
      // The settings read above already booted the host; report the elapsed
      // time of that boot rather than starting a second one.
      return settings
        ? { ok: true as const, detail: '已就绪' }
        : { ok: false as const, detail: settingsError ?? 'sidecar 未启动' };
    },
  });
  await client?.close();
  if (parsed.values.json === true) {
    stdout.write(`${JSON.stringify(checks, null, 2)}\n`);
  } else {
    stdout.write(`${renderDoctor(checks, { logPath, verbose }).join('\n')}\n`);
  }
  return doctorExitCode(checks);
}

async function webCommandFrom(
  parsed: ReturnType<typeof parseArgs>,
  options: CliOptions,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
): Promise<number> {
  if (parsed.values.help) {
    stdout.write(`${present(options, webHelp())}\n`);
    return EXIT_OK;
  }
  const raw = parsed.values.port;
  const port = typeof raw === 'string' ? Number(raw) : 4787;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    stderr.write(`invalid --port\n${present(options, webHelp())}\n`);
    return EXIT_USAGE;
  }
  if ((options.stdout ?? process.stdout) === process.stdout) silenceLogConsole('routine');
  return webCommand({
    stdout,
    stderr,
    port,
    env: options.env ?? process.env,
    ...(parsed.values.once === true ? { once: true } : {}),
  });
}

/**
 * Turns a failed host boot into an actionable message.
 *
 * The host can fail for reasons the user can fix: no platform runtime package
 * (a plain `npm install -g` before the runtime exists, or `--omit=optional`),
 * an interpreter the variable names that is not there. Those get the fix and
 * exit 78; anything else stays a one-line failure with the log path, never a
 * stack trace.
 *
 * @returns Process exit code.
 */
function reportClientFailure(
  error: unknown,
  stderr: NodeJS.WritableStream,
  options: CliOptions,
): number {
  const missing = findRuntimeFailure(error);
  if (missing) {
    if (missing.reason === 'unsupported_platform') {
      stderr.write(`${cliText('runtime.unsupported', { target: missing.target ?? 'unknown' })}\n`);
      stderr.write(`  ${cliText('runtime.unsupportedTargets', { targets: supportedTargetsLine() })}\n`);
      stderr.write(`  ${cliText('runtime.unsupportedManual')}\n`);
      return EXIT_CONFIG;
    }
    if (missing.reason === 'digest_mismatch') {
      stderr.write(`${cliText('runtime.digestMismatch', { file: missing.detail })}\n`);
      stderr.write(`  ${cliText('runtime.reinstall')}\n`);
      return EXIT_CONFIG;
    }
    if (missing.reason === 'invalid_manifest') {
      stderr.write(`${cliText('runtime.invalidManifest', { detail: missing.detail })}\n`);
      stderr.write(`  ${cliText('runtime.reinstall')}\n`);
      return EXIT_CONFIG;
    }
    stderr.write(`${cliText('runtime.missing', { target: missing.target ?? 'unknown' })}\n`);
    stderr.write(`  ${cliText('runtime.missingFix')}\n`);
    stderr.write(`  ${cliText('runtime.missingOverride')}\n`);
    return EXIT_CONFIG;
  }
  stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  if (options.stdout === undefined || options.stdout === process.stdout) {
    stderr.write(`日志：${dataDirFrom({ values: {} } as ReturnType<typeof parseArgs>, options.env ?? process.env)}/logs/main.log\n`);
  }
  return EXIT_TURN_FAILED;
}

/**
 * Walks the error chain for a platform-runtime failure.
 *
 * The boot path wraps the resolver error, so the reason can sit one or two
 * `cause` links down. Matching on the class name keeps this working across the
 * package boundary without importing the shell's error class here.
 *
 * @returns The failure fields, or null when this is a different failure.
 */
function findRuntimeFailure(
  error: unknown,
): { reason: string; target: string | null; detail: string } | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    // Duck-typed on purpose: the error crosses an ESM package boundary, and
    // `instanceof Error` is not reliable across module instances.
    const shaped = current as { name?: unknown; reason?: unknown; target?: unknown; detail?: unknown; message?: unknown; cause?: unknown };
    if (shaped.name === 'SidecarRuntimeMissingError' && typeof shaped.reason === 'string') {
      return {
        reason: shaped.reason,
        target: typeof shaped.target === 'string' ? shaped.target : null,
        detail: typeof shaped.detail === 'string' ? shaped.detail : String(shaped.message ?? ''),
      };
    }
    current = shaped.cause ?? null;
  }
  return null;
}

async function createClientFor(
  parsed: ReturnType<typeof parseArgs>,
  options: CliOptions,
  env: NodeJS.ProcessEnv,
  startSidecar = true,
): Promise<AgentClient> {
  const dataDir = dataDirFrom(parsed, env);
  env.DEEPPATH_USER_DATA_DIR = dataDir;
  const create = options.createClient ?? ((clientOptions: LocalClientOptions) => createLocalClient(clientOptions));
  return create({ dataDir, env, startSidecar: options.createClient ? false : startSidecar, hasWindow: () => true });
}

async function credentialCommand(
  parsed: ReturnType<typeof parseArgs>,
  options: CliOptions,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
  kind: 'login' | 'logout',
): Promise<number> {
  if (parsed.values.help) {
    stdout.write(`${present(options, kind === 'login' ? loginHelp() : logoutHelp())}\n`);
    return EXIT_OK;
  }
  const env = options.env ?? process.env;
  const dataDir = dataDirFrom(parsed, env);
  env.DEEPPATH_USER_DATA_DIR = dataDir;
  applyHostRuntimeEnv(dataDir, env);
  const stdinIsTTY = options.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  if (kind === 'login' && !stdinIsTTY) {
    return loginCommand({
      request: async () => ({ status: 503, data: {} }),
      stdin: options.stdin ?? process.stdin,
      stdout,
      stderr,
      stdinIsTTY: false,
      env,
      dataDir,
    });
  }
  return withClient(
    parsed,
    options,
    async (client) => {
      const request = (method: string, pathname: string, body?: unknown) => client.request(method, pathname, body);
      if (kind === 'logout') return logoutCommand({ request, stdout, stderr });
      return loginCommand({
        request,
        stdin: options.stdin ?? process.stdin,
        stdout,
        stderr,
        stdinIsTTY,
        env,
        dataDir,
      });
    },
    stderr,
    kind === 'login',
  );
}

async function withClient(
  parsed: ReturnType<typeof parseArgs>,
  options: CliOptions,
  body: (client: AgentClient, signal: AbortSignal) => Promise<number>,
  stderr: NodeJS.WritableStream = options.stderr ?? process.stderr,
  startSidecar = true,
): Promise<number> {
  const env = options.env ?? process.env;
  const dataDir = dataDirFrom(parsed, env);
  env.DEEPPATH_USER_DATA_DIR = dataDir;
  const create = options.createClient ?? ((clientOptions: LocalClientOptions) => createLocalClient(clientOptions));
  const controller = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    controller.abort();
  };
  if (options.installSignals) process.on('SIGINT', onSigint);
  const timeout = typeof parsed.values.timeout === 'string' ? parseTimeout(parsed.values.timeout) : null;
  const timer = timeout
    ? setTimeout(() => controller.abort(), timeout)
    : undefined;
  let client: AgentClient | null = null;
  try {
    client = await create({
      dataDir,
      env,
      startSidecar: options.createClient ? false : startSidecar,
      hasWindow: () => true,
    });
    const code = await body(client, controller.signal);
    if (interrupted) return EXIT_INTERRUPTED;
    return code;
  } catch (error) {
    return reportClientFailure(error, stderr, options);
  } finally {
    if (timer) clearTimeout(timer);
    if (options.installSignals) process.off('SIGINT', onSigint);
    await client?.close();
  }
}

function projectSpec(parsed: ReturnType<typeof parseArgs>): ProjectSpec {
  const fs = defaultProjectFs();
  return resolveProjectRequest({
    cwd: process.cwd(),
    ...(typeof parsed.values.project === 'string' ? { projectArg: parsed.values.project } : {}),
    ...(typeof parsed.values.cwd === 'string' ? { cwdArg: parsed.values.cwd } : {}),
    noProject: parsed.values['no-project'] === true,
    ...fs,
  });
}

async function bindProject(
  client: AgentClient,
  spec: ProjectSpec,
  stderr: NodeJS.WritableStream,
): Promise<{ id: string; label: string } | null | number> {
  if (spec.kind === 'none') return null;
  if (spec.kind === 'error') return spec.code;
  const response = await client.request('POST', '/api/v2/projects/resolve', {
    folderPath: spec.dir,
    origin: 'cli',
  });
  const data = response.data as {
    project?: { id?: string; name?: string; folderPath?: string };
    created?: boolean;
    error?: string;
  };
  if (response.status === 403) {
    stderr.write('该产品未启用项目模式，请使用 --no-project。\n');
    return EXIT_USAGE;
  }
  const project = data.project;
  if (response.status !== 200 || !project?.id || !project.name || !project.folderPath) {
    stderr.write(`${data.error ?? `failed to bind project (${response.status})`}\n`);
    return EXIT_USAGE;
  }
  if (data.created) stderr.write(`已绑定项目 ${project.name}：${project.folderPath}\n`);
  return {
    id: project.id,
    label: projectStatusLabel({ name: project.name, folderPath: project.folderPath }),
  };
}

async function bindAndTrust(
  client: AgentClient,
  parsed: ReturnType<typeof parseArgs>,
  spec: ProjectSpec,
  stderr: NodeJS.WritableStream,
): Promise<{ id: string; label: string } | null | number> {
  if (parsed.values.trust === true && spec.kind === 'none') {
    stderr.write('--trust 需要绑定项目，不能与 --no-project 同用。\n');
    return EXIT_USAGE;
  }
  const bound = await bindProject(client, spec, stderr);
  if (typeof bound === 'number' || !bound || parsed.values.trust !== true) return bound;
  const trusted = await client.request('PUT', `/api/v2/projects/${encodeURIComponent(bound.id)}/trust`, { trusted: true });
  if (trusted.status !== 200) {
    const data = trusted.data as { error?: string };
    stderr.write(`${data.error ?? `failed to trust project (${trusted.status})`}\n`);
    return EXIT_TURN_FAILED;
  }
  return bound;
}

async function waitForQuit(stdin: NodeJS.ReadableStream): Promise<void> {
  for await (const chunk of stdin) {
    if (String(chunk).includes('q')) return;
  }
}

function dataDirFrom(parsed: ReturnType<typeof parseArgs>, env: NodeJS.ProcessEnv): string {
  if (typeof parsed.values['data-dir'] === 'string') return parsed.values['data-dir'];
  if (env.DEEPPATH_USER_DATA_DIR) return env.DEEPPATH_USER_DATA_DIR;
  return getUserDataDir();
}

function present(options: CliOptions, text: string): string {
  return renderCommandName(text, options.commandName);
}

function parseTimeout(raw: string): number | null {
  const match = /^(\d+)(ms|s|m)?$/.exec(raw.trim());
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (match[2] === 'ms') return value;
  if (match[2] === 'm') return value * 60_000;
  return value * 1000;
}

async function readTask(words: string[], options: CliOptions): Promise<string> {
  const joined = words.join(' ').trim();
  const tty = options.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  if (joined && joined !== '-') return joined;
  if (joined === '-' || !tty) {
    const stdin = options.stdin ?? process.stdin;
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return Buffer.concat(chunks).toString('utf8');
  }
  return '';
}

/**
 * Reads the package version at runtime.
 *
 * The CLI ships as `dist/` inside its package, so the manifest sits one level
 * up. A missing manifest (a stray build) reports `unknown` rather than
 * throwing: `--version` must never be the thing that fails.
 *
 * @returns The version, or `unknown`.
 */
function cliVersion(): string {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version?: string };
    return manifest.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}
