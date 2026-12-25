#!/usr/bin/env node
/**
 * Publish or preview a Steerable framework release update ("发布更新") on Watcha (观猹, watcha.cn).
 *
 * Warning: Watcha product updates immediately notify followers via site messages
 * and CANNOT be edited or deleted once published. Always verify with --dry-run first;
 * live publishing requires --yes and performs an idempotent duplicate check beforehand.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_WATCHA_API_BASE = 'https://watcha.cn/api/v2';
export const DEFAULT_WATCHA_PRODUCT_ID = 4394; // Steerable (https://watcha.cn/products/steerable)
export const DEFAULT_WATCHA_PRODUCT_SLUG = 'steerable';
export const DEFAULT_WATCHA_PRODUCT_NAME = 'Steerable';
export const DEFAULT_GITHUB_REPO = 'pathlyapp/steerable';
export const DEFAULT_CHANGELOG_REL = 'CHANGELOG.md';
export const WATCHA_MAX_TITLE_LENGTH = 20;
export const REFRESH_TOKEN_WARN_DAYS = 5;

const HEADING_RE =
  /^## \[([^\]]+)\](?:\([^)]*\))?(?:\s*-\s*(\d{4}-\d{2}-\d{2})|\s*\((\d{4}-\d{2}-\d{2})\))?\s*$/gm;

const MARKETING_OR_CI_NOISE_RE =
  /\bwatcha\b|观猹|\bfeishu\b|飞书|\b(?:mobile\s+)?qr\s+funnel\b|^Update homepage product marks\b|^Sync\s+.*\b(?:changelog|release\s+notes)\b|^Bind reusable publish workflows\b|^Keep pack-route integration tests\b|\bduring\s+linux\s+release\s+checks\b|\b(?:aliyun\s+cdn|aliyun\s+oss|cloudflare|wrangler|ossutil)\b|自动化发版|发版流水线|发布流水线|运维/i;

const INTERNAL_RELEASE_SCOPE_RE = /^\*\*(?:release|ops|infra|deploy|ci):\*\*/i;

const LOCKSTEP_FALLBACK_RE = /^Lockstep package and runtime alignment\b/i;

const NEGATIVE_ANCHOR_TRIGGER_RE =
  /未实现|刻意推迟|计划中|尚未(?:实现|接线)|\bunimplemented\b|\bnot implemented\b|\bno implementation yet\b|\bdeliberately (?:deferred|unimplemented)\b|\b(?:is|are) planned\b/i;

const HEADING_ZH_MAP = new Map([
  ['breaking changes', '重要变更'],
  ['added', '新增功能'],
  ['changed', '架构与体验优化'],
  ['fixed', '问题修复'],
  ['changed & fixed', '优化与修复'],
  ["what's new", '新增与优化'],
]);

const HELP_TEXT = `Usage: node scripts/release/watcha-release.mjs [options]

Publish or preview a "Steerable" framework update on Watcha (观猹).

Options:
  --version <v?X.Y.Z>      Target release version (default: root package.json version)
  --changelog <path>       Changelog path (default: CHANGELOG.md)
  --notes-file <path>      Explicit Markdown release notes file
  --stdin                  Read Markdown release notes from stdin
  --title <text>           Custom update title, max 20 chars (default: "Steerable vX.Y.Z")
  --product <id|slug>      Watcha product ID or slug (default: WATCHA_PRODUCT_ID or 4394)
  --api-base <url>         Watcha API v2 base URL (default: https://watcha.cn/api/v2)
  --no-llm                 Disable LLM Chinese translation/polishing
  --dry-run                Validate and preview title + cleaned Chinese Markdown without publishing
  --check-remote           In --dry-run, also query Watcha public API for duplicate versions
  --verify-auth            Exchange token and call /auth/perms to verify login & check expiry
  --setup-gh-secret        Pop up WeChat QR code locally, scan to login, and write WATCHA_REFRESH_TOKEN to GitHub Secrets
  --repo <owner/name>      Primary GitHub repo for secret sync (default: pathlyapp/steerable)
  --extra-repos <a,b>      Comma-separated extra repos to receive WATCHA_REFRESH_TOKEN on login/rotation
  --yes                    Confirm live publication (required when not using --dry-run)
  --force                  Publish even if this version already exists in Watcha launches
  --skip-if-missing-token  Exit 0 cleanly when no Watcha token/credentials are set in env
  --rotate-gh-secret       If Watcha rotates refresh_token, sync WATCHA_REFRESH_TOKEN via gh CLI
  --json-out <path>        Write machine-readable execution result JSON to file
  -h, --help               Show this help message
`;

export function normalizeVersion(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^v/, '');
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(cleaned)) {
    throw new Error(`Invalid semantic version: "${raw ?? ''}"`);
  }
  return cleaned;
}

export function parseJwtExpiryInfo(token, nowMs = Date.now()) {
  const raw = String(token ?? '').trim();
  if (!raw) return null;
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  try {
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson);
    if (typeof payload?.exp !== 'number') return null;
    const expiresAtMs = payload.exp * 1000;
    const remainingMs = expiresAtMs - nowMs;
    const daysRemaining = Math.floor((remainingMs / (1000 * 60 * 60 * 24)) * 10) / 10;
    return {
      expiresAt: new Date(expiresAtMs).toISOString(),
      daysRemaining,
      expiringSoon: daysRemaining <= REFRESH_TOKEN_WARN_DAYS,
      expired: remainingMs <= 0,
    };
  } catch {
    return null;
  }
}

export function extractChangelogSection(markdown, version) {
  const target = normalizeVersion(version);
  const text = String(markdown ?? '');
  const matches = [...text.matchAll(HEADING_RE)];
  for (let i = 0; i < matches.length; i += 1) {
    const ver = matches[i][1].trim();
    if (ver !== target) continue;
    const start = (matches[i].index ?? 0) + matches[i][0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? text.length) : text.length;
    const body = text.slice(start, end).trim();
    if (!body) {
      throw new Error(`CHANGELOG section ## [${target}] is empty.`);
    }
    return body;
  }
  throw new Error(`CHANGELOG is missing section ## [${target}].`);
}

function normalizeHeadingToChinese(rawHeading) {
  const cleaned = String(rawHeading ?? '')
    .trim()
    .replace(/\s*\([A-Za-z&\s']+\)\s*$/, '')
    .trim();
  return HEADING_ZH_MAP.get(cleaned.toLowerCase()) || cleaned || '架构与体验优化';
}

function stripScopeBoldPrefix(text) {
  return text.replace(/^\*\*([^*]+):\*\*\s*/, (_all, scope) => `**${scope.trim()}**：`);
}

/**
 * Strip non-framework marketing/lead-funnel/CI lines from Steerable release notes
 * and normalize section headings into Chinese.
 */
export function cleanSteerableWatchaMarkdown(rawMarkdown, { version } = {}) {
  const lines = String(rawMarkdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let currentHeading = '架构与体验优化';
  let currentItems = [];
  let skipCurrentItem = false;

  const flush = () => {
    if (currentItems.length > 0) {
      sections.push({ heading: currentHeading, items: currentItems });
      currentItems = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || /^---\s*$/.test(trimmed) || trimmed.startsWith('<!--')) continue;

    const hMatch = trimmed.match(/^#{2,6}\s+(.+)$/);
    if (hMatch) {
      flush();
      currentHeading = normalizeHeadingToChinese(hMatch[1]);
      skipCurrentItem = false;
      continue;
    }

    const subMatch = line.match(/^\s{2,}[-*+]\s+(.+)$/);
    if (subMatch) {
      if (skipCurrentItem || currentItems.length === 0) continue;
      const rawSub = subMatch[1].trim();
      const plainSub = rawSub.replace(/^\*\*[^*]+:\*\*\s*/, '').trim();
      if (INTERNAL_RELEASE_SCOPE_RE.test(rawSub) || MARKETING_OR_CI_NOISE_RE.test(plainSub)) continue;
      currentItems[currentItems.length - 1].subs.push(stripScopeBoldPrefix(rawSub));
      continue;
    }

    const bulletMatch = trimmed.match(/^[-*+]\s+(.+)$/);
    const rawBody = (bulletMatch ? bulletMatch[1] : trimmed).trim();
    const plainBody = rawBody.replace(/^\*\*[^*]+:\*\*\s*/, '').trim();
    if (!plainBody || INTERNAL_RELEASE_SCOPE_RE.test(rawBody) || MARKETING_OR_CI_NOISE_RE.test(plainBody)) {
      skipCurrentItem = true;
      continue;
    }

    skipCurrentItem = false;
    currentItems.push({
      plain: plainBody,
      head: `- ${stripScopeBoldPrefix(rawBody)}`,
      subs: [],
    });
  }
  flush();

  const totalNonLockstep = sections.reduce(
    (acc, sec) => acc + sec.items.filter((it) => !LOCKSTEP_FALLBACK_RE.test(it.plain)).length,
    0,
  );

  const blocks = [];
  for (const sec of sections) {
    const filtered =
      totalNonLockstep > 0
        ? sec.items.filter((it) => !LOCKSTEP_FALLBACK_RE.test(it.plain))
        : sec.items;
    if (filtered.length === 0) continue;
    const out = [`### ${sec.heading}`];
    for (const item of filtered) {
      out.push(item.head);
      for (const sub of item.subs) {
        out.push(`  - ${sub}`);
      }
    }
    blocks.push(out.join('\n'));
  }

  if (blocks.length === 0) {
    const verText = version ? normalizeVersion(version) : '';
    return `### 架构与体验优化\n- 同步对齐 Steerable 全栈包与运行时版本${verText ? `（v${verText}）` : ''}。`;
  }
  return blocks.join('\n\n').trim();
}

export function needsChineseTranslation(markdown) {
  const lines = String(markdown ?? '').split('\n');
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('- ')) continue;
    const text = trimmed
      .slice(2)
      .replace(/^\*\*[^*]+\*\*[：:]\s*/, '')
      .replace(/`[^`]*`/g, '')
      .replace(/https?:\/\/\S+/g, '')
      .trim();
    if (!text) continue;
    const cjkCount = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    const latinWords = (text.match(/[A-Za-z]{3,}/g) || []).length;
    if (cjkCount === 0 && latinWords >= 2) {
      return true;
    }
  }
  return false;
}

function loadDotEnv(cwd) {
  const envPath = path.join(cwd, '.env');
  const out = {};
  if (!existsSync(envPath)) return out;
  for (const raw of readFileSync(envPath, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
    out[key] = val;
  }
  return out;
}

export function resolveTranslationLlmConfigs({ cwd = process.cwd(), env = process.env } = {}) {
  const dotenv = loadDotEnv(cwd);
  const get = (key) => String(env[key] ?? dotenv[key] ?? '').trim();
  const candidates = [];

  const addCandidate = (apiKey, rawBaseUrl, rawModel) => {
    if (!apiKey) return;
    let defaultUrl = 'https://api.openai.com/v1';
    let defaultModel = 'gpt-4o-mini';
    if ((rawModel || '').startsWith('deepseek-')) {
      defaultUrl = 'https://api.deepseek.com/v1';
      defaultModel = rawModel;
    }
    let baseUrl = (rawBaseUrl || defaultUrl).replace(/\/+$/, '');
    if (!baseUrl.endsWith('/v1') && !baseUrl.endsWith('/chat/completions')) {
      baseUrl = `${baseUrl}/v1`;
    }
    const endpoint = baseUrl.endsWith('/chat/completions')
      ? baseUrl
      : `${baseUrl}/chat/completions`;
    let endpointHost = '';
    try {
      endpointHost = new URL(endpoint).hostname.toLowerCase();
    } catch {
      endpointHost = '';
    }
    let model = rawModel || defaultModel;
    if (endpointHost === 'deepseek.com' || endpointHost.endsWith('.deepseek.com')) {
      if (!rawModel || model === 'deepseek-chat') {
        model = 'deepseek-flash';
      }
    }
    candidates.push({ apiKey, endpoint, model });
  };

  addCandidate(
    get('CHANGELOG_LLM_API_KEY'),
    get('CHANGELOG_LLM_BASE_URL'),
    get('CHANGELOG_LLM_MODEL'),
  );
  addCandidate(get('DEEPSEEK_API_KEY'), get('DEEPSEEK_BASE_URL') || 'https://api.deepseek.com/v1', 'deepseek-flash');
  addCandidate(get('STEERABLE_API_KEY'), get('STEERABLE_BASE_URL'), get('STEERABLE_MODEL') || 'deepseek-flash');
  addCandidate(get('OPENAI_API_KEY'), get('OPENAI_BASE_URL'), 'gpt-4o-mini');

  const seen = new Set();
  return candidates.filter((c) => {
    const key = `${c.endpoint}|${c.apiKey}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function validateChineseWatchaMarkdown(candidate) {
  let text = String(candidate ?? '').trim();
  if (text.startsWith('```')) {
    const lines = text.split('\n');
    if (lines[0].startsWith('```')) lines.shift();
    if (lines.length > 0 && lines[lines.length - 1].trim() === '```') lines.pop();
    text = lines.join('\n').trim();
  }
  if (!text) return null;
  if (!/^###\s+\S/m.test(text)) return null;
  if (!/^[-*]\s+\S/m.test(text)) return null;
  if (!/[\u4e00-\u9fff]/.test(text)) return null;
  if (NEGATIVE_ANCHOR_TRIGGER_RE.test(text) || /\bwatcha\b|观猹/i.test(text)) return null;
  if (needsChineseTranslation(text)) return null;
  return cleanSteerableWatchaMarkdown(text);
}

export async function localizeSteerableWatchaNotes({
  markdown,
  version,
  cwd = process.cwd(),
  env = process.env,
  noLlm = false,
  fetchImpl = fetch,
} = {}) {
  const cleaned = cleanSteerableWatchaMarkdown(markdown, { version });
  if (noLlm || !needsChineseTranslation(cleaned)) {
    return { markdown: cleaned, translatedByLlm: false };
  }

  const configs = resolveTranslationLlmConfigs({ cwd, env });
  if (configs.length === 0) {
    return { markdown: cleaned, translatedByLlm: false };
  }

  const systemPrompt = [
    '你是开源 AI Agent 开发与治理框架 Steerable 的中文技术发版编辑（发布于「观猹」AI 产品与开发者社区）。',
    '请将输入的英文框架变更记录准确翻译并润色为专业、精炼、面向中文 AI 工程师与开发者的中文更新日志。',
    '严格遵守以下规则：',
    '1. 仅使用三级标题（`### 新增功能`、`### 架构与体验优化`、`### 问题修复` 或 `### 重要变更`）与 `- ` 无序列表；禁止输出顶层 `#` 或 `##` 版本号，禁止用代码块包裹全文。',
    '2. 每条可保留清晰的模块加粗前缀（如 `- **运行时（Runtime）**：...`、`- **桌面壳层（Shell）**：...`、`- **CLI**：...`）。',
    '3. 准确保留所有代码标识符、工具名、包名、协议术语与平台名（如 `OpenCode`、`generate_image`、TypeScript、Python、Linux、MCP，代码符号用反引号包裹）。',
    '4. 剔除所有运维、CI 发版流水线、官网分站/CDN/OSS、营销引流二维码、飞书通知或观猹（Watcha）同步相关条目，只陈述本次版本交付的框架能力与修复。',
  ].join('\n');

  for (const cfg of configs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const resp = await fetchImpl(cfg.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0.2,
          messages: [
            { role: 'system', content: systemPrompt },
            {
              role: 'user',
              content: `框架版本：Steerable v${normalizeVersion(version)}\n\n待翻译为中文的变更条目：\n${cleaned}`,
            },
          ],
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = await resp.json();
      const content = data?.choices?.[0]?.message?.content;
      const validated = validateChineseWatchaMarkdown(content);
      if (validated) {
        return { markdown: validated, translatedByLlm: true };
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[watcha-release] LLM Chinese translation attempt skipped (${msg}).\n`);
    } finally {
      clearTimeout(timer);
    }
  }
  return { markdown: cleaned, translatedByLlm: false };
}

export function buildWatchaTitle({
  version,
  customTitle,
  productName = DEFAULT_WATCHA_PRODUCT_NAME,
} = {}) {
  const normalizedVersion = normalizeVersion(version);
  if (customTitle !== undefined && customTitle !== null && String(customTitle).trim() !== '') {
    const cleaned = String(customTitle).trim();
    if (cleaned.length > WATCHA_MAX_TITLE_LENGTH) {
      throw new Error(
        `Watcha title exceeds ${WATCHA_MAX_TITLE_LENGTH} chars (${cleaned.length}): "${cleaned}". ` +
          `Pass a shorter --title "<=${WATCHA_MAX_TITLE_LENGTH} chars>".`,
      );
    }
    return cleaned;
  }

  const cleanProductName = String(productName || DEFAULT_WATCHA_PRODUCT_NAME).trim();
  const shortBrand = cleanProductName.split(/\s+/)[0] || DEFAULT_WATCHA_PRODUCT_NAME;
  const candidates = [
    `${cleanProductName} v${normalizedVersion}`,
    `${shortBrand} v${normalizedVersion}`,
    `v${normalizedVersion}`,
  ];
  for (const candidate of candidates) {
    if (candidate.length <= WATCHA_MAX_TITLE_LENGTH) {
      return candidate;
    }
  }
  throw new Error(
    `Cannot fit version v${normalizedVersion} into Watcha's ${WATCHA_MAX_TITLE_LENGTH}-character title limit.`,
  );
}

export function parseInlineMarkdown(rawText) {
  const text = String(rawText ?? '');
  if (!text) return [];

  const nodes = [];
  const tokenRe =
    /(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|~~([^~]+)~~|`([^`]+)`|\*([^*]+)\*)/g;

  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push({ type: 'text', text: text.slice(lastIndex, match.index) });
    }
    if (match[2] !== undefined && match[3] !== undefined) {
      nodes.push({
        type: 'text',
        text: match[2],
        marks: [{ type: 'link', attrs: { href: match[3], target: '_blank' } }],
      });
    } else if (match[4] !== undefined) {
      nodes.push({ type: 'text', text: match[4], marks: [{ type: 'bold' }] });
    } else if (match[5] !== undefined) {
      nodes.push({ type: 'text', text: match[5], marks: [{ type: 'strike' }] });
    } else if (match[6] !== undefined) {
      nodes.push({ type: 'text', text: match[6], marks: [{ type: 'code' }] });
    } else if (match[7] !== undefined) {
      nodes.push({ type: 'text', text: match[7], marks: [{ type: 'italic' }] });
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push({ type: 'text', text: text.slice(lastIndex) });
  }
  return nodes;
}

function makeParagraph(text) {
  const inline = parseInlineMarkdown(text);
  return inline.length > 0 ? { type: 'paragraph', content: inline } : { type: 'paragraph' };
}

export function extractDocPlainText(node) {
  if (!node || typeof node !== 'object') return '';
  const chunks = [];
  const walk = (cur) => {
    if (!cur || typeof cur !== 'object') return;
    if (cur.type === 'text' && typeof cur.text === 'string') {
      chunks.push(cur.text);
    }
    if (Array.isArray(cur.content)) {
      for (const child of cur.content) walk(child);
    }
    if (cur.type === 'paragraph' || cur.type === 'heading' || cur.type === 'codeBlock') {
      chunks.push('\n');
    }
  };
  walk(node);
  return chunks.join('');
}

export function markdownToWatchaDoc(markdown) {
  const normalized = String(markdown ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    throw new Error('Cannot build Watcha description document from empty release notes.');
  }

  const lines = normalized.split('\n');
  const content = [];
  let index = 0;

  while (index < lines.length) {
    const rawLine = lines[index];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      index += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim() || null;
      const codeLines = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith('```')) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      const codeText = codeLines.join('\n');
      content.push({
        type: 'codeBlock',
        attrs: { language: lang },
        ...(codeText ? { content: [{ type: 'text', text: codeText }] } : {}),
      });
      continue;
    }

    if (/^(?:---|\*\*\*|___)\s*$/.test(trimmed)) {
      content.push({ type: 'horizontalRule' });
      index += 1;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(3, Math.max(1, headingMatch[1].length));
      const headingInline = parseInlineMarkdown(headingMatch[2].trim());
      if (headingInline.length > 0) {
        content.push({
          type: 'heading',
          attrs: { level },
          content: headingInline,
        });
      }
      index += 1;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteParagraphs = [];
      while (index < lines.length && lines[index].trim().startsWith('>')) {
        const quoteText = lines[index].trim().replace(/^>\s?/, '').trim();
        if (quoteText) quoteParagraphs.push(makeParagraph(quoteText));
        index += 1;
      }
      if (quoteParagraphs.length > 0) {
        content.push({ type: 'blockquote', content: quoteParagraphs });
      }
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (index < lines.length) {
        const current = lines[index];
        const topBullet = current.match(/^\s?[-*+]\s+(.+)$/);
        if (!topBullet) break;

        const itemContent = [makeParagraph(topBullet[1].trim())];
        const subItems = [];
        index += 1;

        while (index < lines.length) {
          const subMatch = lines[index].match(/^\s{2,}[-*+]\s+(.+)$/);
          if (!subMatch) break;
          subItems.push({
            type: 'listItem',
            content: [makeParagraph(subMatch[1].trim())],
          });
          index += 1;
        }

        if (subItems.length > 0) {
          itemContent.push({ type: 'bulletList', content: subItems });
        }
        items.push({ type: 'listItem', content: itemContent });
      }

      if (items.length > 0) {
        content.push({ type: 'bulletList', content: items });
      }
      continue;
    }

    const orderedFirst = trimmed.match(/^(\d+)\.\s+(.+)$/);
    if (orderedFirst) {
      const start = Number.parseInt(orderedFirst[1], 10) || 1;
      const items = [];
      while (index < lines.length) {
        const orderedMatch = lines[index].trim().match(/^\d+\.\s+(.+)$/);
        if (!orderedMatch) break;
        items.push({
          type: 'listItem',
          content: [makeParagraph(orderedMatch[1].trim())],
        });
        index += 1;
      }
      content.push({
        type: 'orderedList',
        attrs: { start },
        content: items,
      });
      continue;
    }

    content.push(makeParagraph(trimmed));
    index += 1;
  }

  const doc = { type: 'doc', content };
  if (!extractDocPlainText(doc).trim()) {
    throw new Error('Watcha description ProseMirror document has no visible text content.');
  }
  return doc;
}

export const WATCHA_COMMUNITY_FOOTER = [
  '---',
  '',
  '> 关注微信公众号 **Steerable**（微信号：`steerable_ai`），获取深度实战教程与架构评测，后台回复 **「加群」** 加入中文技术交流群；或直接打开 [免密钥在线演示](https://steerableframework.com/demo/) 即点即试。',
].join('\n');

export function appendWatchaCommunityFooter(markdown) {
  const trimmed = String(markdown ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('steerable_ai')) return trimmed;
  return `${trimmed}\n\n${WATCHA_COMMUNITY_FOOTER}`;
}

export async function loadSteerableWatchaNotes({
  cwd = process.cwd(),
  version,
  changelogPath,
  notesFile,
  stdinText,
  noLlm = false,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const normalizedVersion = normalizeVersion(version);
  let rawNotes = '';
  let source = 'changelog';

  if (stdinText !== undefined) {
    rawNotes = String(stdinText);
    source = 'stdin-clean';
  } else if (notesFile) {
    rawNotes = readFileSync(path.resolve(cwd, notesFile), 'utf8');
    source = 'notes-file-clean';
  } else {
    const curatedNotesPath = !changelogPath
      ? path.resolve(cwd, 'scripts/release/watcha-notes', `${normalizedVersion}.md`)
      : '';
    if (curatedNotesPath && existsSync(curatedNotesPath)) {
      rawNotes = readFileSync(curatedNotesPath, 'utf8');
      source = 'curated-watcha-zh';
    } else {
      const resolvedChangelog = path.resolve(cwd, changelogPath || DEFAULT_CHANGELOG_REL);
      if (!existsSync(resolvedChangelog)) {
        throw new Error(`CHANGELOG.md not found: ${resolvedChangelog}`);
      }
      rawNotes = extractChangelogSection(readFileSync(resolvedChangelog, 'utf8'), normalizedVersion);
    }
  }

  const localized = await localizeSteerableWatchaNotes({
    markdown: rawNotes,
    version: normalizedVersion,
    cwd,
    env,
    noLlm,
    fetchImpl,
  });

  if (!localized.markdown.trim()) {
    throw new Error(`Release notes for v${normalizedVersion} are empty after cleaning.`);
  }
  return {
    version: normalizedVersion,
    notes: appendWatchaCommunityFooter(localized.markdown),
    source: localized.translatedByLlm ? `${source}+llm-zh` : source,
    translatedByLlm: localized.translatedByLlm,
  };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findExistingVersionLaunch(launches, { version, title }) {
  if (!Array.isArray(launches) || launches.length === 0) return null;
  const normalizedVersion = normalizeVersion(version);
  const normalizedTitle = String(title ?? '').trim();
  const versionBoundaryRe = new RegExp(
    `(?:^|[^0-9.])v?${escapeRegExp(normalizedVersion)}(?![0-9.])`,
    'i',
  );

  for (const item of launches) {
    const itemTitle = String(item?.title ?? '').trim();
    if (!itemTitle) continue;
    if (normalizedTitle && itemTitle === normalizedTitle) {
      return item;
    }
    if (versionBoundaryRe.test(itemTitle)) {
      return item;
    }
  }
  return null;
}

function maskSecretForGitHubActions(secret, env = process.env) {
  if (secret && env.GITHUB_ACTIONS === 'true') {
    process.stdout.write(`::add-mask::${secret}\n`);
  }
}

async function watchaRequest(
  apiBase,
  endpoint,
  { method = 'GET', body, token, fetchImpl = fetch } = {},
) {
  const base = apiBase.replace(/\/+$/, '');
  const url = `${base}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
  const headers = {
    Accept: 'application/json',
    Origin: 'https://watcha.cn',
    Referer: 'https://watcha.cn/submit?tab=manage',
    'User-Agent': 'Steerable-ReleaseBot/1.0 (+https://steerableframework.com)',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=UTF-8';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetchImpl(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const rawText = await response.text();
  let parsed = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  const businessStatus = parsed?.statusCode;
  const isHttpOk = response.status >= 200 && response.status < 300;
  const isBusinessOk =
    businessStatus === undefined || businessStatus === 200 || businessStatus === 201;

  if (!isHttpOk || !isBusinessOk) {
    const message =
      parsed?.message ||
      parsed?.detail ||
      rawText.slice(0, 200) ||
      `HTTP ${response.status}`;
    const error = new Error(
      `Watcha API ${method} ${endpoint} failed (${response.status}): ${message}`,
    );
    error.status = response.status;
    error.businessStatus = businessStatus;
    throw error;
  }

  return parsed ?? {};
}

async function resolveProductInfo(apiBase, productRef, fetchImpl) {
  const raw = String(productRef ?? DEFAULT_WATCHA_PRODUCT_ID).trim();
  if (/^\d+$/.test(raw)) {
    const id = Number.parseInt(raw, 10);
    try {
      const resp = await watchaRequest(apiBase, `/products/${id}`, { fetchImpl });
      return {
        id,
        slug: resp?.data?.slug || DEFAULT_WATCHA_PRODUCT_SLUG,
        name: resp?.data?.name || DEFAULT_WATCHA_PRODUCT_NAME,
        status: resp?.data?.status || 'PUBLISHED',
      };
    } catch {
      return {
        id,
        slug: DEFAULT_WATCHA_PRODUCT_SLUG,
        name: DEFAULT_WATCHA_PRODUCT_NAME,
        status: 'PUBLISHED',
      };
    }
  }

  const resp = await watchaRequest(apiBase, `/products/${encodeURIComponent(raw)}`, { fetchImpl });
  const id = Number.parseInt(String(resp?.data?.id ?? ''), 10);
  if (!Number.isFinite(id) || id <= 0) {
    throw new Error(`Could not resolve numeric Watcha product_id for "${raw}".`);
  }
  return {
    id,
    slug: resp?.data?.slug || raw,
    name: resp?.data?.name || raw,
    status: resp?.data?.status || 'UNKNOWN',
  };
}

async function fetchProductLaunches(apiBase, productId, { token, fetchImpl } = {}) {
  const resp = await watchaRequest(apiBase, `/products/${productId}/launches?skip=0&limit=50`, {
    token,
    fetchImpl,
  });
  return Array.isArray(resp?.data?.items) ? resp.data.items : [];
}

function hasWatchaCredentials(env = process.env) {
  return Boolean(
    env.WATCHA_REFRESH_TOKEN?.trim() ||
      env.WATCHA_ACCESS_TOKEN?.trim() ||
      (env.WATCHA_ACCOUNT?.trim() && env.WATCHA_PASSWORD?.trim()),
  );
}

async function resolveWatchaAccessToken(apiBase, { env = process.env, fetchImpl = fetch } = {}) {
  const refreshToken = env.WATCHA_REFRESH_TOKEN?.trim();
  if (refreshToken) {
    try {
      const resp = await watchaRequest(apiBase, '/auth/access-token', {
        method: 'POST',
        body: { refresh_token: refreshToken },
        fetchImpl,
      });
      const accessToken = resp?.data?.access_token;
      if (!accessToken) {
        throw new Error('Watcha /auth/access-token response did not include data.access_token');
      }
      const nextRefresh = resp?.data?.refresh_token || refreshToken;
      maskSecretForGitHubActions(accessToken, env);
      if (nextRefresh) maskSecretForGitHubActions(nextRefresh, env);
      return {
        accessToken,
        authMethod: 'refresh_token',
        effectiveRefreshToken: nextRefresh,
        rotatedRefreshToken: nextRefresh && nextRefresh !== refreshToken ? nextRefresh : null,
        refreshExpiry: parseJwtExpiryInfo(nextRefresh),
      };
    } catch (error) {
      if (error?.status === 401) {
        throw new Error(
          'WATCHA_REFRESH_TOKEN has expired or been revoked (HTTP 401). ' +
            'Run `pnpm release:watcha:login` locally and scan the WeChat QR code to renew it.',
        );
      }
      throw error;
    }
  }

  const directAccessToken = env.WATCHA_ACCESS_TOKEN?.trim();
  if (directAccessToken) {
    maskSecretForGitHubActions(directAccessToken, env);
    return {
      accessToken: directAccessToken,
      authMethod: 'access_token',
      effectiveRefreshToken: null,
      rotatedRefreshToken: null,
      refreshExpiry: null,
    };
  }

  const account = env.WATCHA_ACCOUNT?.trim();
  const password = env.WATCHA_PASSWORD?.trim();
  if (account && password) {
    const resp = await watchaRequest(apiBase, '/auth/signin', {
      method: 'POST',
      body: { account, password, verify_code: '' },
      fetchImpl,
    });
    const accessToken = resp?.data?.access_token;
    if (!accessToken) {
      throw new Error('Watcha /auth/signin response did not include data.access_token');
    }
    const nextRefresh = resp?.data?.refresh_token || '';
    maskSecretForGitHubActions(accessToken, env);
    if (nextRefresh) maskSecretForGitHubActions(nextRefresh, env);
    return {
      accessToken,
      authMethod: 'password_signin',
      effectiveRefreshToken: nextRefresh || null,
      rotatedRefreshToken: nextRefresh || null,
      refreshExpiry: parseJwtExpiryInfo(nextRefresh),
    };
  }

  throw new Error(
    'Missing Watcha credentials. Configure WATCHA_REFRESH_TOKEN in GitHub Secrets:\n' +
      '  Run locally: pnpm release:watcha:login',
  );
}

function resolveTargetRepos({ repo, extraRepos = [], env = process.env }) {
  const primary = (repo || env.GITHUB_REPOSITORY || DEFAULT_GITHUB_REPO).trim();
  const fromEnv = String(env.WATCHA_EXTRA_REPOS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([primary, ...extraRepos.map((s) => s.trim()).filter(Boolean), ...fromEnv].filter(Boolean))];
}

function writeGitHubSecrets(
  secretName,
  secretValue,
  { repos, env = process.env, spawnImpl = spawnSync, bestEffortExtra = false } = {},
) {
  if (!secretValue || !Array.isArray(repos) || repos.length === 0) {
    return [];
  }
  const childEnv = { ...env };
  if (env.GH_TOKEN?.trim()) {
    childEnv.GH_TOKEN = env.GH_TOKEN.trim();
  }
  const synced = [];
  for (let i = 0; i < repos.length; i += 1) {
    const targetRepo = repos[i];
    const res = spawnImpl('gh', ['secret', 'set', secretName, '--repo', targetRepo], {
      input: secretValue,
      encoding: 'utf8',
      env: childEnv,
    });
    if (res.status !== 0) {
      if (bestEffortExtra && i > 0) continue;
      const stderr = String(res.stderr || '').trim();
      throw new Error(
        `gh secret set ${secretName} --repo ${targetRepo} failed: ${stderr || `exit ${res.status}`}`,
      );
    }
    synced.push(targetRepo);
  }
  return synced;
}

export async function setupWatchaGitHubSecretViaQr({
  apiBase = DEFAULT_WATCHA_API_BASE,
  repo = DEFAULT_GITHUB_REPO,
  extraRepos = [],
  env = process.env,
  fetchImpl = fetch,
  spawnImpl = spawnSync,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxPolls = 90,
  pollIntervalMs = 2000,
  stdout = process.stdout,
} = {}) {
  const qrResp = await watchaRequest(apiBase, '/auth/3rd/qrcode?type=wechat_miniprogram', {
    fetchImpl,
  });
  const qrDataUri = String(qrResp?.data?.qrcode ?? '');
  const reqSecret = String(qrResp?.data?.req_secret ?? '');
  const base64Match = qrDataUri.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!base64Match || !reqSecret) {
    throw new Error('Failed to obtain WeChat login QR code from Watcha (/auth/3rd/qrcode).');
  }

  const ext = base64Match[1] === 'png' ? 'png' : 'jpg';
  const qrFile = path.join(tmpdir(), `watcha-steerable-login-qr-${process.pid}.${ext}`);
  writeFileSync(qrFile, Buffer.from(base64Match[2], 'base64'), { mode: 0o600 });

  try {
    if (process.platform === 'darwin') {
      spawnImpl('open', [qrFile], { stdio: 'ignore' });
    } else if (process.platform === 'linux') {
      spawnImpl('xdg-open', [qrFile], { stdio: 'ignore' });
    }
    const targetRepos = resolveTargetRepos({ repo, extraRepos, env });
    stdout.write(`WeChat QR image saved to: ${qrFile}\n`);
    stdout.write(
      `Please scan the QR code with WeChat to authorize Watcha publishing for: ${targetRepos.join(', ')}\n`,
    );

    let scannedLogged = false;
    for (let attempt = 0; attempt < maxPolls; attempt += 1) {
      await sleepImpl(pollIntervalMs);
      const statusResp = await watchaRequest(
        apiBase,
        `/auth/3rd/qrcode/status?secret=${encodeURIComponent(reqSecret)}`,
        { fetchImpl },
      );
      const status = statusResp?.data?.status;
      if (status === 'scanned' && !scannedLogged) {
        scannedLogged = true;
        stdout.write('QR code scanned; please tap Confirm on your phone...\n');
        continue;
      }
      if (status === 'expired') {
        throw new Error('Watcha WeChat QR code expired. Re-run `pnpm release:watcha:login`.');
      }
      if (status === 'cancelled') {
        throw new Error('Watcha WeChat login was cancelled.');
      }
      if (status === 'logged_in') {
        const profile = statusResp?.data?.profile || {};
        const refreshToken = String(profile.refresh_token || '').trim();
        const accessToken = String(profile.access_token || '').trim();
        if (!refreshToken) {
          throw new Error('Watcha QR login succeeded, but no refresh_token was returned.');
        }
        if (accessToken) {
          await watchaRequest(apiBase, '/auth/perms', { token: accessToken, fetchImpl });
        }
        const syncedRepos = writeGitHubSecrets('WATCHA_REFRESH_TOKEN', refreshToken, {
          repos: targetRepos,
          env,
          spawnImpl,
        });
        const expiry = parseJwtExpiryInfo(refreshToken);
        return {
          status: 'secret_configured',
          repo: targetRepos[0],
          syncedRepos,
          nickname: profile.nickname || profile.username || String(profile.id || 'unknown'),
          refreshExpiry: expiry,
        };
      }
    }
    throw new Error('Timed out waiting for WeChat QR scan.');
  } finally {
    rmSync(qrFile, { force: true });
  }
}

export async function publishWatchaRelease({
  cwd = process.cwd(),
  version,
  changelogPath,
  notesFile,
  stdinText,
  customTitle,
  product = process.env.WATCHA_PRODUCT_ID || DEFAULT_WATCHA_PRODUCT_ID,
  apiBase = process.env.WATCHA_API_BASE_URL || DEFAULT_WATCHA_API_BASE,
  repo = process.env.GITHUB_REPOSITORY || DEFAULT_GITHUB_REPO,
  extraRepos = [],
  noLlm = false,
  dryRun = false,
  checkRemote = false,
  verifyAuth = false,
  yes = false,
  force = false,
  skipIfMissingToken = false,
  rotateGhSecret = false,
  env = process.env,
  fetchImpl = fetch,
  spawnImpl = spawnSync,
} = {}) {
  const targetRepos = resolveTargetRepos({ repo, extraRepos, env });

  if (verifyAuth) {
    const productInfo = await resolveProductInfo(apiBase, product, fetchImpl);
    const auth = await resolveWatchaAccessToken(apiBase, { env, fetchImpl });
    await watchaRequest(apiBase, '/auth/perms', { token: auth.accessToken, fetchImpl });
    let syncedRepos = [];
    if (auth.rotatedRefreshToken && rotateGhSecret && env.GH_TOKEN?.trim()) {
      syncedRepos = writeGitHubSecrets('WATCHA_REFRESH_TOKEN', auth.rotatedRefreshToken, {
        repos: targetRepos,
        env,
        spawnImpl,
        bestEffortExtra: true,
      });
    }
    return {
      status: 'auth_verified',
      version: version ? normalizeVersion(version) : 'n/a',
      tag: version ? `v${normalizeVersion(version)}` : 'n/a',
      notesSource: 'none',
      productId: productInfo.id,
      productSlug: productInfo.slug,
      productUrl: `https://watcha.cn/products/${productInfo.slug}`,
      title: '',
      markdown: '',
      descriptionDoc: null,
      existingLaunch: null,
      authMethod: auth.authMethod,
      refreshExpiry: auth.refreshExpiry,
      rotatedRefreshTokenSynced: syncedRepos.length > 0,
      syncedRepos,
    };
  }

  let targetVersion = version;
  if (!targetVersion) {
    const pkgPath = path.join(cwd, 'package.json');
    if (!existsSync(pkgPath)) {
      throw new Error(`package.json not found in ${cwd}; pass --version explicitly.`);
    }
    targetVersion = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
  }

  const loaded = await loadSteerableWatchaNotes({
    cwd,
    version: targetVersion,
    changelogPath,
    notesFile,
    stdinText,
    noLlm,
    env,
    fetchImpl,
  });
  let title = buildWatchaTitle({ version: loaded.version, customTitle });
  const descriptionDoc = markdownToWatchaDoc(loaded.notes);

  const baseResult = {
    status: 'dry_run',
    version: loaded.version,
    tag: `v${loaded.version}`,
    notesSource: loaded.source,
    translatedByLlm: loaded.translatedByLlm,
    productId: /^\d+$/.test(String(product)) ? Number(product) : null,
    productSlug: DEFAULT_WATCHA_PRODUCT_SLUG,
    productUrl: `https://watcha.cn/products/${DEFAULT_WATCHA_PRODUCT_SLUG}`,
    title,
    markdown: loaded.notes,
    descriptionDoc,
    existingLaunch: null,
    refreshExpiry: parseJwtExpiryInfo(env.WATCHA_REFRESH_TOKEN),
    rotatedRefreshTokenSynced: false,
    syncedRepos: [],
  };

  if (dryRun) {
    if (checkRemote) {
      const productInfo = await resolveProductInfo(apiBase, product, fetchImpl);
      title = buildWatchaTitle({
        version: loaded.version,
        customTitle,
        productName: productInfo.name,
      });
      baseResult.title = title;
      baseResult.productId = productInfo.id;
      baseResult.productSlug = productInfo.slug;
      baseResult.productUrl = `https://watcha.cn/products/${productInfo.slug}`;
      const launches = await fetchProductLaunches(apiBase, productInfo.id, { fetchImpl });
      const existing = findExistingVersionLaunch(launches, { version: loaded.version, title });
      if (existing) {
        baseResult.existingLaunch = {
          id: existing.id,
          title: existing.title,
          create_at: existing.create_at,
        };
      }
    }
    return baseResult;
  }

  if (!yes) {
    throw new Error(
      'Refusing live Watcha publication without --yes (published updates notify all followers and cannot be edited or deleted).\n' +
        `  Preview first: node scripts/release/watcha-release.mjs --version ${loaded.version} --dry-run\n` +
        `  Publish live:  node scripts/release/watcha-release.mjs --version ${loaded.version} --yes`,
    );
  }

  if (!hasWatchaCredentials(env) && skipIfMissingToken) {
    return {
      ...baseResult,
      status: 'skipped_no_token',
    };
  }

  const productInfo = await resolveProductInfo(apiBase, product, fetchImpl);
  title = buildWatchaTitle({
    version: loaded.version,
    customTitle,
    productName: productInfo.name,
  });
  baseResult.title = title;
  baseResult.productId = productInfo.id;
  baseResult.productSlug = productInfo.slug;
  baseResult.productUrl = `https://watcha.cn/products/${productInfo.slug}`;

  if (productInfo.status && productInfo.status !== 'PUBLISHED') {
    throw new Error(
      `Watcha product "${productInfo.name}" (id=${productInfo.id}) status is "${productInfo.status}"; ` +
        'only PUBLISHED products can publish updates.',
    );
  }

  if (!force) {
    const publicLaunches = await fetchProductLaunches(apiBase, productInfo.id, { fetchImpl });
    const existing = findExistingVersionLaunch(publicLaunches, {
      version: loaded.version,
      title,
    });
    if (existing) {
      return {
        ...baseResult,
        status: 'already_published',
        existingLaunch: {
          id: existing.id,
          title: existing.title,
          create_at: existing.create_at,
        },
      };
    }
  }

  const auth = await resolveWatchaAccessToken(apiBase, { env, fetchImpl });
  baseResult.refreshExpiry = auth.refreshExpiry;
  if (auth.rotatedRefreshToken && rotateGhSecret && env.GH_TOKEN?.trim()) {
    const syncedRepos = writeGitHubSecrets('WATCHA_REFRESH_TOKEN', auth.rotatedRefreshToken, {
      repos: targetRepos,
      env,
      spawnImpl,
      bestEffortExtra: true,
    });
    baseResult.rotatedRefreshTokenSynced = syncedRepos.length > 0;
    baseResult.syncedRepos = syncedRepos;
  }

  await watchaRequest(apiBase, `/products/${productInfo.id}/launches`, {
    method: 'POST',
    token: auth.accessToken,
    body: {
      product_id: productInfo.id,
      title,
      description: descriptionDoc,
    },
    fetchImpl,
  });

  return {
    ...baseResult,
    status: 'published',
  };
}

export function parseArgs(argv) {
  const options = {
    noLlm: false,
    dryRun: false,
    checkRemote: false,
    verifyAuth: false,
    setupGhSecret: false,
    yes: false,
    force: false,
    stdin: false,
    skipIfMissingToken: false,
    rotateGhSecret: false,
  };
  const valueFlags = new Map([
    ['--version', 'version'],
    ['--changelog', 'changelogPath'],
    ['--notes-file', 'notesFile'],
    ['--title', 'customTitle'],
    ['--product', 'product'],
    ['--api-base', 'apiBase'],
    ['--repo', 'repo'],
    ['--extra-repos', 'extraReposRaw'],
    ['--json-out', 'jsonOut'],
  ]);
  const booleanFlags = new Map([
    ['--no-llm', 'noLlm'],
    ['--dry-run', 'dryRun'],
    ['--check-remote', 'checkRemote'],
    ['--verify-auth', 'verifyAuth'],
    ['--setup-gh-secret', 'setupGhSecret'],
    ['--yes', 'yes'],
    ['--force', 'force'],
    ['--stdin', 'stdin'],
    ['--skip-if-missing-token', 'skipIfMissingToken'],
    ['--rotate-gh-secret', 'rotateGhSecret'],
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }
    const boolKey = booleanFlags.get(arg);
    if (boolKey) {
      options[boolKey] = true;
      continue;
    }
    const valKey = valueFlags.get(arg);
    if (!valKey) {
      throw new Error(`Unknown argument: ${arg}\nRun with --help for usage examples.`);
    }
    if (options[valKey] !== undefined) {
      throw new Error(`Duplicate argument: ${arg}`);
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Missing value for ${arg}`);
    }
    options[valKey] = next;
    i += 1;
  }

  if (options.stdin && options.notesFile) {
    throw new Error('Cannot combine --stdin and --notes-file.');
  }
  options.extraRepos = options.extraReposRaw
    ? options.extraReposRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  return options;
}

function writeJsonOutput(jsonOut, cwd, payload) {
  const resolved = path.resolve(cwd, jsonOut);
  mkdirSync(path.dirname(resolved), { recursive: true });
  writeFileSync(resolved, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    cwd = process.cwd(),
    env = process.env,
    fetchImpl = fetch,
    spawnImpl = spawnSync,
    sleepImpl,
    readStdin = () => readFileSync(0, 'utf8'),
    stdout = process.stdout,
  } = {},
) {
  const options = parseArgs(argv);
  if (options.help) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  const apiBase = options.apiBase ?? env.WATCHA_API_BASE_URL ?? DEFAULT_WATCHA_API_BASE;
  const repo = options.repo ?? env.GITHUB_REPOSITORY ?? DEFAULT_GITHUB_REPO;

  if (options.setupGhSecret) {
    const loginResult = await setupWatchaGitHubSecretViaQr({
      apiBase,
      repo,
      extraRepos: options.extraRepos,
      env,
      fetchImpl,
      spawnImpl,
      sleepImpl,
      stdout,
    });
    if (options.jsonOut) {
      writeJsonOutput(options.jsonOut, cwd, loginResult);
    }
    stdout.write(`status: ${loginResult.status}\n`);
    stdout.write(`account: ${loginResult.nickname}\n`);
    stdout.write(`synced_repos: ${loginResult.syncedRepos.join(', ')}\n`);
    if (loginResult.refreshExpiry) {
      stdout.write(
        `expires_at: ${loginResult.refreshExpiry.expiresAt} (${loginResult.refreshExpiry.daysRemaining}d)\n`,
      );
    }
    return 0;
  }

  const stdinText = options.stdin ? readStdin() : undefined;
  const result = await publishWatchaRelease({
    cwd,
    version: options.version,
    changelogPath: options.changelogPath,
    notesFile: options.notesFile,
    stdinText,
    customTitle: options.customTitle,
    product: options.product ?? env.WATCHA_PRODUCT_ID ?? DEFAULT_WATCHA_PRODUCT_ID,
    apiBase,
    repo,
    extraRepos: options.extraRepos,
    noLlm: options.noLlm,
    dryRun: options.dryRun,
    checkRemote: options.checkRemote,
    verifyAuth: options.verifyAuth,
    yes: options.yes,
    force: options.force,
    skipIfMissingToken: options.skipIfMissingToken,
    rotateGhSecret: options.rotateGhSecret,
    env,
    fetchImpl,
    spawnImpl,
  });

  if (options.jsonOut) {
    writeJsonOutput(options.jsonOut, cwd, result);
  }

  stdout.write(`status: ${result.status}\n`);
  if (result.version && result.version !== 'n/a') {
    stdout.write(`version: v${result.version}\n`);
  }
  if (result.title) {
    stdout.write(`title: ${result.title}\n`);
  }
  if (result.productId) {
    stdout.write(`product_id: ${result.productId}\n`);
  }
  stdout.write(`url: ${result.productUrl}\n`);
  stdout.write(`notes_source: ${result.notesSource}\n`);
  if (result.refreshExpiry) {
    stdout.write(
      `refresh_token_days_remaining: ${result.refreshExpiry.daysRemaining} (${result.refreshExpiry.expiresAt})\n`,
    );
  }
  if (result.existingLaunch) {
    stdout.write(
      `existing_launch: #${result.existingLaunch.id} (${result.existingLaunch.title})\n`,
    );
  }
  if (result.status === 'dry_run') {
    stdout.write('\n--- Watcha Cleaned Markdown Preview ---\n');
    stdout.write(`${result.markdown}\n`);
  }
  return 0;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
