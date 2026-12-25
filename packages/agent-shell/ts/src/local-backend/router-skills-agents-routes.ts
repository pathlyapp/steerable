import fs from 'node:fs';
import path from 'node:path';
import { getAppRootDir } from '../runtime.js';
import type { ScopedStore } from '../storage/scoped-store.js';
import { normalizeToolPolicy } from './agent-capability.js';
import type { ToolRouter } from '../tool-router.js';
import {
  classifySkillOrigin,
  getUserSkillsDir,
  loadSkills,
} from './skill-loader.js';
import * as skillInstall from './skill-install.js';
import {
  downloadRemoteSkillArchive,
  extractAndVerifySkillArchive,
  publicKeyFingerprintFromDerHex,
  resolveEffectiveSkillTrustPolicy,
  SkillTrustVerificationError,
  verifySkillDirectory,
  type SkillTrustPolicy,
} from '../security/skill-trust.js';
import {
  notFound,
  toRecord,
  type LocalBackendRequest,
  type LocalBackendResponse,
} from './router-helpers.js';

export interface SkillsAgentsRouteContext {
  request: LocalBackendRequest;
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  store: ScopedStore;
  toolRouter: ToolRouter;
}

export async function handleSkillsAgentsHttpRoute(
  ctx: SkillsAgentsRouteContext,
): Promise<LocalBackendResponse | null> {
  const { request, method, pathname, searchParams, store, toolRouter } = ctx;

  if (method === 'GET' && pathname === '/api/v2/chat-agents') {
    const includeArchived = searchParams.get('include_archived') === 'true';
    const agents = await store.listChatAgents(includeArchived);
    return {
      status: 200,
      data: {
        agents,
        total: agents.length,
      },
    };
  }

  if (method === 'POST' && pathname === '/api/v2/chat-agents') {
    const payload = toRecord(request.body);
    const agent = await store.createChatAgent({
      name: String(payload.name || '新助手'),
      icon: typeof payload.icon === 'string' ? payload.icon : null,
      color: typeof payload.color === 'string' ? payload.color : null,
      description: typeof payload.description === 'string' ? payload.description : null,
      rolePrompt: typeof payload.rolePrompt === 'string' ? payload.rolePrompt : null,
      forbiddenPrompt: typeof payload.forbiddenPrompt === 'string' ? payload.forbiddenPrompt : null,
      skillIds: Array.isArray(payload.skillIds)
        ? payload.skillIds.map((item) => String(item))
        : [],
      toolPolicy: normalizeToolPolicy(payload.toolPolicy),
      allowExternalSkills:
        typeof payload.allowExternalSkills === 'boolean' ? payload.allowExternalSkills : true,
      loadAllSkills: Boolean(payload.loadAllSkills),
      model:
        typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : null,
      reasoningEffort:
        typeof payload.reasoningEffort === 'string' && payload.reasoningEffort.trim()
          ? payload.reasoningEffort.trim()
          : null,
      isBuiltin: false,
      isArchived: false,
      sortOrder: typeof payload.sortOrder === 'number' ? payload.sortOrder : 0,
    });
    return {
      status: 200,
      data: { agent },
    };
  }

  if (method === 'GET' && pathname === '/api/v2/chat-agents/skills') {
    try {
      const modules = await loadSkills({ reload: true, ignoreConditions: true });
      const skills = modules.map((m) => {
        const origin = classifySkillOrigin(m.skillsDir);
        return {
          id: m.dirName || m.name,
          name: m.name,
          displayName: m.displayName || '',
          description: m.description,
          priority: m.priority,
          tags: m.tags,
          layer: m.layer,
          modelInvocable: m.modelInvocable,
          source: 'harness',
          origin,
          enabled: true,
          toolsCount: 0,
          isBuiltin: origin === 'builtin',
        };
      });
      const originRank = (s: { origin: string }) =>
        s.origin === 'user' ? 0 : s.origin === 'workspace' ? 1 : 2;
      skills.sort((a, b) => originRank(a) - originRank(b));
      return {
        status: 200,
        data: { skills },
      };
    } catch (err) {
      return {
        status: 500,
        data: { error: String(err) },
      };
    }
  }

  if (method === 'GET' && pathname === '/api/v2/skills/trust-policy') {
    const policy = resolveEffectiveSkillTrustPolicy();
    return {
      status: 200,
      data: {
        requireSignature: policy.requireSignature,
        trustedKeyFingerprints: policy.trustedPublicKeys.map((k) =>
          publicKeyFingerprintFromDerHex(k),
        ),
        protectedNames: policy.protectedNames,
        blockedDomains: policy.blockedDomains,
        blockedIds: policy.blockedIds,
        installedProvenance: skillInstall.listInstalledSkillProvenance?.() ?? [],
      },
    };
  }

  if (method === 'POST' && pathname === '/api/v2/skills/verify') {
    const payload = toRecord(request.body);
    const cleanup: string[] = [];
    try {
      const archiveUrl = typeof payload.archiveUrl === 'string' ? payload.archiveUrl.trim() : '';
      const archivePath =
        typeof payload.archivePath === 'string' ? payload.archivePath.trim() : '';
      const sourceDir = typeof payload.sourceDir === 'string' ? payload.sourceDir.trim() : '';
      const expectedSha256 =
        typeof payload.expectedSha256 === 'string' && payload.expectedSha256.trim()
          ? payload.expectedSha256.trim()
          : undefined;
      const policy =
        payload.policy && typeof payload.policy === 'object' && !Array.isArray(payload.policy)
          ? (payload.policy as Partial<SkillTrustPolicy>)
          : undefined;

      let report;
      if (archiveUrl) {
        const dl = await downloadRemoteSkillArchive({
          archiveUrl,
          expectedSha256,
          policy,
        });
        cleanup.push(dl.tempArchivePath);
        const extracted = extractAndVerifySkillArchive({
          archivePath: dl.tempArchivePath,
          expectedSha256: dl.archiveSha256,
          policy,
          sourceUrlOverride: archiveUrl,
        });
        cleanup.push(extracted.extractDir);
        report = extracted.report;
      } else if (archivePath) {
        const extracted = extractAndVerifySkillArchive({
          archivePath,
          expectedSha256,
          policy,
        });
        cleanup.push(extracted.extractDir);
        report = extracted.report;
      } else if (sourceDir) {
        report = verifySkillDirectory({ dir: sourceDir, policy });
      } else {
        return {
          status: 400,
          data: { error: 'One of sourceDir, archivePath, or archiveUrl is required' },
        };
      }
      return {
        status: 200,
        data: { ok: true, report },
      };
    } catch (err) {
      if (err instanceof SkillTrustVerificationError) {
        return {
          status: 422,
          data: { ok: false, code: err.code, error: err.message },
        };
      }
      return {
        status: 400,
        data: { ok: false, error: err instanceof Error ? err.message : String(err) },
      };
    } finally {
      for (const p of cleanup) {
        fs.rmSync(p, { recursive: true, force: true });
      }
    }
  }

  if (method === 'POST' && pathname === '/api/v2/skills/install-verified') {
    const payload = toRecord(request.body);
    try {
      const result = await skillInstall.installVerifiedSkillBundle({
        sourceDir:
          typeof payload.sourceDir === 'string' ? payload.sourceDir.trim() || undefined : undefined,
        archivePath:
          typeof payload.archivePath === 'string'
            ? payload.archivePath.trim() || undefined
            : undefined,
        archiveUrl:
          typeof payload.archiveUrl === 'string'
            ? payload.archiveUrl.trim() || undefined
            : undefined,
        expectedSha256:
          typeof payload.expectedSha256 === 'string'
            ? payload.expectedSha256.trim() || undefined
            : undefined,
        policy:
          payload.policy && typeof payload.policy === 'object' && !Array.isArray(payload.policy)
            ? (payload.policy as Partial<SkillTrustPolicy>)
            : undefined,
      });
      await loadSkills({ reload: true, ignoreConditions: true }).catch(() => {});
      return {
        status: 200,
        data: {
          success: true,
          name: result.name,
          trustLevel: result.report.trustLevel,
          provenance: result.provenance,
        },
      };
    } catch (err) {
      if (err instanceof SkillTrustVerificationError) {
        return {
          status: 422,
          data: { success: false, code: err.code, error: err.message },
        };
      }
      return {
        status: 400,
        data: { success: false, error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (method === 'POST' && pathname === '/api/v2/chat-agents/skills/import') {
    const payload = toRecord(request.body);
    const importPath = String(payload.path || '').trim();
    if (!importPath) {
      console.error('[Skills Import] Error: path is required');
      return {
        status: 400,
        data: { error: 'path is required' },
      };
    }

    console.log('[Skills Import] ======= Starting Import =======');
    console.log(`[Skills Import] Input path: "${importPath}"`);

    try {
      const cwd = process.cwd();
      console.log(`[Skills Import] Current working directory (cwd): "${cwd}"`);
      const candidates: string[] = [];
      const normalizedImportPath = importPath.replace(/\\/g, '/');
      // `@app/...` resolves relative to getAppRootDir(); legacy prefix alias is retained for compatibility.
      const appPrefixed = normalizedImportPath.startsWith('@app/')
        ? normalizedImportPath.slice('@app/'.length)
        : normalizedImportPath.startsWith('@deeppath-agent/') // shell-neutral:allow - legacy app-root import alias
          ? normalizedImportPath.slice('@deeppath-agent/'.length) // shell-neutral:allow - legacy app-root import alias
          : null;
      if (appPrefixed !== null) {
        candidates.push(path.join(cwd, appPrefixed), path.join(getAppRootDir(), appPrefixed));
      } else if (path.isAbsolute(importPath)) {
        candidates.push(importPath);
      } else {
        candidates.push(path.join(cwd, importPath), path.join(getAppRootDir(), importPath));
      }
      console.log('[Skills Import] Checking path candidates:', candidates);

      let skillMdPath: string | null = null;
      for (const c of candidates) {
        console.log(`[Skills Import] Checking candidate: "${c}"`);
        if (fs.existsSync(c)) {
          const skillMd = path.join(c, 'SKILL.md');
          console.log(
            `[Skills Import] Candidate directory exists. Checking for SKILL.md: "${skillMd}"`,
          );
          if (fs.existsSync(skillMd) && fs.statSync(skillMd).isFile()) {
            skillMdPath = skillMd;
            console.log(`[Skills Import] -> Match found (file): "${skillMdPath}"`);
            break;
          }
          if (fs.statSync(c).isFile() && c.endsWith('SKILL.md')) {
            skillMdPath = c;
            console.log(`[Skills Import] -> Match found (direct SKILL.md file): "${skillMdPath}"`);
            break;
          }
        } else {
          console.log('[Skills Import] Candidate path does not exist on disk.');
        }
      }

      if (!skillMdPath) {
        console.error('[Skills Import] Error: No SKILL.md found in any candidates.');
        return {
          status: 404,
          data: { error: `未找到技能文件，请检查路径中是否存在 SKILL.md 文件: ${importPath}` },
        };
      }

      const sourceDir = path.dirname(skillMdPath);
      console.log(`[Skills Import] Resolved source directory: "${sourceDir}"`);
      const { name: skillName, dest } = skillInstall.installSkillFromDirectory(sourceDir);
      console.log(`[Skills Import] Copied source to: "${dest}" (name=${skillName})`);

      console.log('[Skills Import] Reloading skill loader cache...');
      const reloadedModules = await loadSkills({ reload: true, ignoreConditions: true });
      console.log(
        '[Skills Import] Reload complete. Currently loaded modules (all):',
        reloadedModules.map((m) => m.name),
      );

      console.log('[Skills Import] ======= Success! =======');
      return {
        status: 200,
        data: {
          success: true,
          name: skillName,
          status: 'imported',
        },
      };
    } catch (err) {
      console.error('[Skills Import] Exception occurred during import:', err);
      return {
        status: 500,
        data: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (method === 'DELETE' && pathname.startsWith('/api/v2/chat-agents/skills/delete/')) {
    let skillName: string;
    try {
      skillName = decodeURIComponent(
        pathname.slice('/api/v2/chat-agents/skills/delete/'.length),
      ).trim();
    } catch {
      return {
        status: 400,
        data: { error: 'skillName is not valid percent-encoding' },
      };
    }
    if (!skillName) {
      return {
        status: 400,
        data: { error: 'skillName is required' },
      };
    }

    try {
      const userSkillsDir = getUserSkillsDir();
      const resolvedSkillsDir = path.resolve(userSkillsDir);
      const isInsideSkillsDir = (candidate: string): boolean => {
        const resolved = path.resolve(candidate);
        return (
          resolved === resolvedSkillsDir || resolved.startsWith(resolvedSkillsDir + path.sep)
        );
      };

      let deleted = false;

      const directTarget = path.join(userSkillsDir, skillName);
      if (isInsideSkillsDir(directTarget) && fs.existsSync(directTarget)) {
        fs.rmSync(directTarget, { recursive: true, force: true });
        deleted = true;
      } else if (fs.existsSync(userSkillsDir)) {
        const entries = fs.readdirSync(userSkillsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const skillDir = path.join(userSkillsDir, entry.name);
          if (!isInsideSkillsDir(skillDir)) continue;

          if (entry.name.toLowerCase() === skillName.toLowerCase()) {
            fs.rmSync(skillDir, { recursive: true, force: true });
            deleted = true;
            break;
          }

          const skillFile = path.join(skillDir, 'SKILL.md');
          if (fs.existsSync(skillFile)) {
            try {
              const content = fs.readFileSync(skillFile, 'utf8');
              let parsedName = '';
              if (content.startsWith('---')) {
                const rest = content.slice(3);
                const end = rest.indexOf('\n---');
                if (end !== -1) {
                  const fmRaw = rest.slice(0, end);
                  const nameMatch = fmRaw.match(/^name:\s*(.+)$/m);
                  if (nameMatch && nameMatch[1]) {
                    parsedName = nameMatch[1].trim().replace(/^["']|["']$/g, '');
                  }
                }
              }
              if (parsedName.toLowerCase() === skillName.toLowerCase()) {
                fs.rmSync(skillDir, { recursive: true, force: true });
                deleted = true;
                break;
              }
            } catch (e) {
              console.warn(`[Skills Delete] Error reading ${skillFile}:`, e);
            }
          }
        }
      }

      await loadSkills({ reload: true, ignoreConditions: true });

      return {
        status: 200,
        data: { success: true, deleted },
      };
    } catch (err) {
      return {
        status: 500,
        data: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (method === 'GET' && pathname === '/api/v2/chat-agents/templates') {
    return {
      status: 200,
      data: { templates: [] },
    };
  }

  if (method === 'GET' && pathname === '/api/v2/chat-agents/tools') {
    return {
      status: 200,
      data: {
        tools: toolRouter.listSchemas().map((tool) => ({
          name: tool.name,
          description: tool.description,
          category: tool.name.startsWith('mcp_') ? 'external' : 'local',
          classification: tool.name.includes('write') ? 'write' : 'read',
        })),
      },
    };
  }

  if (method === 'POST' && pathname === '/api/v2/chat-agents/generate') {
    const payload = toRecord(request.body);
    const description = String(payload.description || '').trim();
    const draftName = description ? description.slice(0, 16) : '新助手';
    return {
      status: 200,
      data: {
        draft: {
          name: draftName,
          icon: 'Bot',
          color: '#4f46e5',
          description: description || '本地生成的助手草稿',
          rolePrompt: '你是一个专注执行和拆解任务的本地助手。',
          forbiddenPrompt: null,
          skillIds: [],
          toolPolicy: { mode: 'all', tools: [] },
          allowExternalSkills: true,
        },
      },
    };
  }

  const chatAgentMatch = pathname.match(/^\/api\/v2\/chat-agents\/([^/]+)$/);
  if (chatAgentMatch) {
    const agentId = chatAgentMatch[1];
    if (method === 'GET') {
      const agent = await store.getChatAgent(agentId);
      if (!agent) return notFound('Agent not found');
      return { status: 200, data: agent };
    }
    if (method === 'PATCH') {
      const payload = toRecord(request.body);
      const agent = await store.updateChatAgent(agentId, {
        name: typeof payload.name === 'string' ? payload.name : undefined,
        icon: typeof payload.icon === 'string' ? payload.icon : undefined,
        color: typeof payload.color === 'string' ? payload.color : undefined,
        description: typeof payload.description === 'string' ? payload.description : undefined,
        rolePrompt: typeof payload.rolePrompt === 'string' ? payload.rolePrompt : undefined,
        forbiddenPrompt:
          typeof payload.forbiddenPrompt === 'string' ? payload.forbiddenPrompt : undefined,
        skillIds: Array.isArray(payload.skillIds)
          ? payload.skillIds.map((item) => String(item))
          : undefined,
        toolPolicy: payload.toolPolicy ? normalizeToolPolicy(payload.toolPolicy) : undefined,
        allowExternalSkills:
          typeof payload.allowExternalSkills === 'boolean'
            ? payload.allowExternalSkills
            : undefined,
        loadAllSkills:
          typeof payload.loadAllSkills === 'boolean' ? payload.loadAllSkills : undefined,
        model:
          typeof payload.model === 'string'
            ? payload.model.trim() || null
            : payload.model === null
              ? null
              : undefined,
        reasoningEffort:
          typeof payload.reasoningEffort === 'string'
            ? payload.reasoningEffort.trim() || null
            : payload.reasoningEffort === null
              ? null
              : undefined,
        isArchived: typeof payload.isArchived === 'boolean' ? payload.isArchived : undefined,
        sortOrder: typeof payload.sortOrder === 'number' ? payload.sortOrder : undefined,
      });
      if (!agent) return notFound('Agent not found');
      return { status: 200, data: { agent } };
    }
    if (method === 'DELETE') {
      const ok = await store.archiveChatAgent(agentId);
      if (!ok) return notFound('Agent not found');
      return {
        status: 200,
        data: { id: agentId, status: 'archived' },
      };
    }
  }

  return null;
}
