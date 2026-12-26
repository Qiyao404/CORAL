import type { FastifyInstance } from 'fastify';
import { existsSync, readFileSync } from 'fs';
import type { FilesystemSkillRegistry } from '../skill-runtime/filesystem-registry.js';
import type { SkillExecutor } from '../skill-runtime/skill-executor.js';
import { resolveArtifactPath } from '../skill-runtime/artifact-path.js';
import { platformConfig } from '../services/config.js';
import type { SkillAdoptionRecord } from '../services/skill-adoption-store.js';
import {
  writeSkillAtomic,
  moveToTrash,
  validateSkillName,
  SkillExistsError,
  SkillNameInvalidError,
  PathTraversalError,
  SkillEffectsDroppedError,
  manifestToFrontmatter,
} from '../skill-runtime/skill-writer.js';
import {
  SKILL_CONFIRM_TOKEN_HEADER as CONFIRM_HEADER,
  issueSkillConfirmToken,
  verifySkillConfirmToken,
  type SkillConfirmAction,
} from '../security/skill-confirm-token.js';

export function registerSkillRoutes(
  app: FastifyInstance,
  registry: FilesystemSkillRegistry,
  executor: SkillExecutor,
  /** 可选的旁路数据：技能的采纳记录（版本历史接口一并返回）；不给就没有 */
  opts: { listAdoptions?: (skillName: string) => SkillAdoptionRecord[] } = {},
) {
  // 列表
  app.get('/api/skills', async (request) => {
    const { domain, status, tag, source } = request.query as any;
    let skills = registry.listAll();

    if (domain) skills = skills.filter(s => s.domain === domain);
    if (status) skills = skills.filter(s => s.status === status);
    if (tag) skills = skills.filter(s => s.tags.includes(tag));
    if (source) skills = skills.filter(s => s.source === source);

    return {
      total: skills.length,
      items: skills.map(s => ({
        name: s.name,
        version: s.version,
        description: s.description,
        domain: s.domain,
        capabilities: s.capabilities,
        executionMode: s.executionMode,
        status: s.status,
        costLevel: s.costLevel,
        tags: s.tags,
        humanGate: s.humanGate,
        estimatedDurationMs: s.estimatedDurationMs,
        loadedAt: s.loadedAt,
        source: s.source,
        createdBy: s.createdBy,
        consumesCompanyProfile: s.consumesCompanyProfile || false,
      })),
    };
  });

  // 详情（v1.1.0：返回完整 promptContent + frontmatter，便于前端编辑）
  app.get('/api/skills/:name', async (request, reply) => {
    const { name } = request.params as any;
    const { full } = request.query as any;
    const skill = registry.getByName(name);

    if (!skill) {
      return reply.status(404).send({ error: `Skill "${name}" 未找到` });
    }

    const wantFull = String(full || '') === '1' || String(full || '') === 'true';
    const promptContent = wantFull
      ? skill.promptContent
      : skill.promptContent.substring(0, 500) + (skill.promptContent.length > 500 ? '...' : '');

    return {
      ...skill,
      promptContent,
      frontmatter: manifestToFrontmatter(skill),
    };
  });

  // 测试执行 Skill
  app.post('/api/skills/:name/test', async (request, reply) => {
    const { name } = request.params as any;
    const { input, companyProfileOverride } = (request.body || {}) as any;

    const skill = registry.getByName(name);
    if (!skill) {
      return reply.status(404).send({ error: `Skill "${name}" 未找到` });
    }

    const result = await executor.execute({
      skillName: name,
      input: input || {},
      context: {
        taskId: 'test-' + Date.now(),
        agentId: 'test-agent',
        userId: 'tester',
        companyProfileOverride,
      },
    });

    return result;
  });

  // ─── v1.1.0 CRUD ────────────────────────────────────────

  /**
   * 内置技能的二次确认：编辑 / 删除必须带为本技能、本动作签发的一次性令牌（security/skill-confirm-token.ts）。
   * 原先是"在请求头里写上技能名"——名字谁都能写，拦不住任何自己拼请求的调用方。
   */
  const builtinGuard = (token: string | undefined, name: string, action: SkillConfirmAction, verb: string) => {
    const why = token ? verifySkillConfirmToken(token, name, action) : `缺少令牌（请求头 ${CONFIRM_HEADER}）`;
    if (!why) return null;
    return {
      error: `内置 Skill ${verb}需要二次确认：先取一枚一次性令牌（POST /api/skills/${name}/confirm-token，action 填 "${action}"），再在请求头 ${CONFIRM_HEADER} 里带上。本次被拒的原因：${why}`,
      code: 'BUILTIN_GUARD',
    };
  };

  // 取二次确认用的一次性令牌（界面在用户点了确认之后现取一枚）。这是写接口：运行时自己发的请求取不到
  app.post('/api/skills/:name/confirm-token', async (request, reply) => {
    const { name } = request.params as any;
    const body = (request.body || {}) as { action?: string };
    try {
      validateSkillName(name);
    } catch (err: any) {
      return reply.status(400).send({ error: err.message, code: err.code });
    }
    if (body.action !== 'edit' && body.action !== 'delete') {
      return reply.status(400).send({ error: 'action 必须是 "edit" 或 "delete"', code: 'BAD_ACTION' });
    }
    if (!registry.getByName(name)) {
      return reply.status(404).send({ error: `Skill "${name}" 不存在` });
    }
    return issueSkillConfirmToken(name, body.action);
  });

  // PUT 编辑（含 builtin 二次确认守卫）
  app.put('/api/skills/:name', async (request, reply) => {
    const { name } = request.params as any;
    const body = (request.body || {}) as any;

    try {
      validateSkillName(name);
    } catch (err: any) {
      return reply.status(400).send({ error: err.message, code: err.code });
    }

    const existing = registry.getByName(name);
    if (!existing) {
      return reply.status(404).send({ error: `Skill "${name}" 不存在` });
    }

    if (existing.source === 'builtin') {
      const denied = builtinGuard(request.headers[CONFIRM_HEADER] as string | undefined, name, 'edit', '编辑');
      if (denied) return reply.status(403).send(denied);
    }

    if (!body.frontmatter || typeof body.frontmatter !== 'object') {
      return reply.status(400).send({ error: '缺少 frontmatter 字段' });
    }
    if (typeof body.promptContent !== 'string') {
      return reply.status(400).send({ error: '缺少 promptContent 字段' });
    }

    // 强制 frontmatter.name 与 URL 参数一致
    body.frontmatter.name = name;
    if (existing.source === 'user' && !body.frontmatter.source) {
      body.frontmatter.source = 'user';
    }

    try {
      // 修订把清单里的效果声明弄丢 → 落盘函数直接拒绝（什么都没写）；确实要去掉声明要明确写 allowEffectDrop: true
      writeSkillAtomic(registry.getSkillsDir(), name, {
        frontmatter: body.frontmatter,
        promptContent: body.promptContent,
        referenceContent: body.referenceContent,
        scriptContent: body.scriptContent,
        scriptEntry: body.frontmatter.script_entry,
      }, { overwrite: true, keepHistory: true, allowEffectDrop: body.allowEffectDrop === true });

      await registry.reloadSkill(name);
      const updated = registry.getByName(name);
      return { success: true, skill: updated };
    } catch (err: any) {
      if (err instanceof PathTraversalError) {
        return reply.status(400).send({ error: err.message, code: err.code });
      }
      if (err instanceof SkillNameInvalidError) {
        return reply.status(400).send({ error: err.message, code: err.code });
      }
      if (err instanceof SkillEffectsDroppedError) {
        return reply.status(400).send({ error: err.message, code: err.code, dropped: err.dropped });
      }
      return reply.status(500).send({ error: `保存失败: ${err.message}` });
    }
  });

  // DELETE
  app.delete('/api/skills/:name', async (request, reply) => {
    const { name } = request.params as any;
    const { physical } = request.query as any;
    const wantPhysical = String(physical || '') === 'true' || String(physical || '') === '1';

    try {
      validateSkillName(name);
    } catch (err: any) {
      return reply.status(400).send({ error: err.message, code: err.code });
    }

    const existing = registry.getByName(name);
    if (!existing) {
      return reply.status(404).send({ error: `Skill "${name}" 不存在` });
    }

    if (existing.source === 'builtin') {
      const denied = builtinGuard(request.headers[CONFIRM_HEADER] as string | undefined, name, 'delete', '删除');
      if (denied) return reply.status(403).send(denied);
    }

    try {
      registry.removeSkill(name);
      let trashedTo: string | undefined;
      if (wantPhysical) {
        trashedTo = moveToTrash(registry.getSkillsDir(), name);
      }
      return { success: true, name, physical: wantPhysical, trashedTo };
    } catch (err: any) {
      return reply.status(500).send({ error: `删除失败: ${err.message}` });
    }
  });

  // 版本历史（演化提议的安全网）：.history/ 各版本 + 与当前内容的 unified diff；采纳记录（为什么采纳某一版）另列
  app.get('/api/skills/:name/history', async (request, reply) => {
    const { name } = request.params as any;
    try {
      validateSkillName(name);
    } catch {
      return reply.status(400).send({ error: 'Skill 名不合法' });
    }
    const { listHistory } = await import('../services/skill-history-service.js');
    const r = listHistory(platformConfig.skillsDir, name);
    return { skill: name, versions: r.versions, currentChars: r.current.length, adoptions: opts.listAdoptions?.(name) ?? [] };
  });

  // 回滚到指定历史版本（当前版本自动备份进 .history/ — 回滚本身可回滚）
  app.post('/api/skills/:name/rollback', async (request, reply) => {
    const { name } = request.params as any;
    const body = (request.body || {}) as { file?: string; allowEffectDrop?: boolean };
    if (typeof body.file !== 'string' || !body.file.trim()) {
      return reply.status(400).send({ error: '需要 file（.history 内的版本文件名）' });
    }
    try {
      validateSkillName(name);
    } catch {
      return reply.status(400).send({ error: 'Skill 名不合法' });
    }
    const { rollback } = await import('../services/skill-history-service.js');
    const r = rollback(platformConfig.skillsDir, name, body.file, { allowEffectDrop: body.allowEffectDrop === true });
    // 旧版本里没有当前版本的效果声明 → 不回滚（带错误码回去，界面据此提示）；确实要去掉声明要明确写 allowEffectDrop: true
    if (!r.ok && 'dropped' in r) {
      return reply.status(400).send({ error: r.error, code: 'SKILL_EFFECTS_DROPPED', dropped: r.dropped });
    }
    if (!r.ok) return reply.status(404).send({ error: r.error });
    try {
      await registry.reloadSkill(name);
    } catch (err: any) {
      return { ...r, note: `已写盘但热重载失败（下次启动生效）: ${err?.message ?? err}` };
    }
    return r;
  });

  // 产物下载（FR-C8）：路径经 resolveArtifactPath 校验（防同前缀兄弟目录穿越）
  app.get('/api/skills/:name/artifacts', async (request, reply) => {
    const { name } = request.params as any;
    const { path: queryPath } = request.query as any;
    const skill = registry.getByName(name);
    if (!skill) return reply.status(404).send({ error: 'Skill 不存在' });
    if (!queryPath || typeof queryPath !== 'string') {
      return reply.status(400).send({ error: '缺少 path 参数' });
    }
    const candidate = resolveArtifactPath(skill.skillDirPath, queryPath);
    if (!candidate) {
      return reply.status(400).send({ error: '路径非法' });
    }
    if (!existsSync(candidate)) {
      return reply.status(404).send({ error: '文件不存在' });
    }
    const buf = readFileSync(candidate);
    const lower = candidate.toLowerCase();
    if (lower.endsWith('.md')) reply.header('Content-Type', 'text/markdown; charset=utf-8');
    else if (lower.endsWith('.csv')) reply.header('Content-Type', 'text/csv; charset=utf-8');
    else if (lower.endsWith('.json')) reply.header('Content-Type', 'application/json; charset=utf-8');
    else reply.header('Content-Type', 'application/octet-stream');
    return reply.send(buf);
  });
}
