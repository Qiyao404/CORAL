import type { FastifyInstance } from 'fastify';
import { MemoryService } from '../services/memory-service.js';
import { MemoryUsageService } from '../services/memory-usage-service.js';
import { MemoryEntityService } from '../services/memory-entity-service.js';
import { RunBudgetSettingsService } from '../services/run-budget-settings.js';
import { auditMemory } from '../services/dream.js';
import { commitMerge, undoLastMerge, buildMergePrompt, previewMerge } from '../services/memory-router.js';
import { platformConfig } from '../services/config.js';
import { dirname as pathDirname } from 'path';
import type { SearchStore } from '../store/search-store.js';
import type { EvolutionService } from '../services/evolution-service.js';

/**
 * 创新点③：记忆查看/编辑 API — 透明性卖点可视化（Settings 页记忆卡）。
 * GET /api/memory 附带使用统计（命中次数 / 疑似误导 / 陈旧度 — 只标记不处置）。
 * POST /api/memory/audit 离线对账：记忆库 ↔ 历史轨迹核对，矛盾生成改写提议（人审闸门）。
 */
// memory merge 互斥锁：合并期间（LLM 调用数秒）阻止并发 merge/edit 防数据丢失
let mergeLock = false;
// 对账互斥锁：审计是多文件 LLM 批处理，防止重复点击并发跑两轮
let auditLock = false;
// 实体补建互斥锁
let entityLock = false;

export function registerMemoryRoutes(
  app: FastifyInstance,
  deps: {
    getSearch: () => SearchStore;
    getEvolution: () => EvolutionService;
    /** 合并用哪个模型（缺省 = 正式客户端；测试可以换成桩） */
    mergeLlm?: () => { chat(req: { messages: Array<{ role: string; content: string }>; maxTokens?: number }): Promise<{ content: string }> };
  } = {
    getSearch: () => null as any,
    getEvolution: () => null as any,
  },
): void {
  const service = () => new MemoryService(platformConfig.memoryDir);
  const usage = () => new MemoryUsageService(platformConfig.memoryDir);

  app.get('/api/memory', async () => {
    const svc = service();
    const files = svc.list();
    const eff = new RunBudgetSettingsService(pathDirname(platformConfig.databasePath)).effective();
    const entitySvc = new MemoryEntityService(platformConfig.memoryDir);
    return {
      items: files,
      dir: platformConfig.memoryDir,
      usage: usage().stats(svc),
      entities: { ...entitySvc.summary(), active: entitySvc.active(svc, eff), threshold: eff.entityIndexThreshold, enabled: eff.entityIndexEnabled },
    };
  });

  // 实体索引存量补建（人工触发 — 中途启用时为已有记忆建索引）
  app.post('/api/memory/entities/backfill', async (_request, reply) => {
    if (entityLock) return reply.status(409).send({ error: '补建正在进行中，请稍后再试' });
    entityLock = true;
    try {
      const { llmClient } = await import('../services/llm-client.js');
      const svc = service();
      const entitySvc = new MemoryEntityService(platformConfig.memoryDir);
      const r = await entitySvc.backfill(svc, llmClient as any);
      return { ...r, summary: entitySvc.summary() };
    } catch (err: any) {
      return reply.status(502).send({ error: `补建失败: ${err?.message ?? err}` });
    } finally {
      entityLock = false;
    }
  });

  // 离线对账（Dreaming）：空闲时对照原始轨迹核对记忆条目 — 只提议，改写走人审
  app.post('/api/memory/audit', async (_request, reply) => {
    if (auditLock) return reply.status(409).send({ error: '对账正在进行中，请稍后再试' });
    auditLock = true;
    try {
      const { llmClient } = await import('../services/llm-client.js');
      const result = await auditMemory({
        svc: service(),
        llm: llmClient as any,
        search: deps.getSearch(),
        evolution: deps.getEvolution(),
      });
      return result;
    } catch (err: any) {
      return reply.status(502).send({ error: `对账失败: ${err?.message ?? err}` });
    } finally {
      auditLock = false;
    }
  });

  // 多文件合并为一（LLM 全保留整理）：内容一条不丢，仅按主题重组；被并入的原文件
  /** 合并用的模型：正式客户端按需加载（不在这个模块顶层拉起整套配置）；测试经 deps 换成桩 */
  const mergeLlm = async () => deps.mergeLlm
    ? deps.mergeLlm()
    : (await import('../services/llm-client.js')).llmClient;

  /** 校验合并入参：文件名、数量、目标名、文件存在；不合法 → 直接回响应（返回 reply），合法 → 返回读到的内容 */
  const readMergeInputs = async (body: { names?: string[]; target?: string; maxChars?: unknown }, reply: { status(code: number): { send(payload: unknown): unknown } }) => {
    const svc = service();
    const names = Array.isArray(body.names) ? body.names.map(n => svc.sanitizeName(String(n))) : [];
    if (names.some(n => !n)) return { error: reply.status(400).send({ error: '存在不合法的文件名' }) };
    const uniq = [...new Set(names as string[])];
    if (uniq.length < 2) return { error: reply.status(400).send({ error: '至少选择 2 个文件才能合并' }) };
    if (uniq.length > 12) return { error: reply.status(400).send({ error: '单次最多合并 12 个文件' }) };
    const target = body.target ? svc.sanitizeName(body.target) : uniq[0];
    if (!target) return { error: reply.status(400).send({ error: '目标文件名不合法' }) };
    if (body.maxChars !== undefined && body.maxChars !== null && (typeof body.maxChars !== 'number' || !Number.isInteger(body.maxChars) || body.maxChars < 0 || body.maxChars > 10_000_000)) {
      return { error: reply.status(400).send({ error: 'maxChars 须为 0–10000000 的整数（0 = 不限）' }) };
    }
    const contents: Array<{ name: string; content: string }> = [];
    for (const n of uniq) {
      const r = svc.read(n);
      if (!r) return { error: reply.status(404).send({ error: `记忆文件不存在: ${n}` }) };
      contents.push({ name: n, content: r.content });
    }
    return { svc, uniq, target, contents, maxChars: typeof body.maxChars === 'number' ? body.maxChars : null };
  };

  // 合并预演（C7）：真的调模型出合并稿、过一遍预演报告，但不写盘、不备份——先看再决定要不要合并
  app.post('/api/memory/merge/preview', async (request, reply) => {
    if (mergeLock) return reply.status(409).send({ error: '合并正在进行中，请稍后再试' });
    mergeLock = true;
    try {
      const inputs = await readMergeInputs((request.body || {}) as { names?: string[]; target?: string; maxChars?: unknown }, reply);
      if ('error' in inputs) return inputs.error;
      let merged: string;
      try {
        const res = await (await mergeLlm()).chat({ messages: [{ role: 'user', content: buildMergePrompt(inputs.contents) }], maxTokens: 8000 });
        merged = String(res.content ?? '').trim();
      } catch (err: any) {
        return reply.status(502).send({ error: `LLM 合并失败: ${err?.message ?? err}` });
      }
      return { merged, preview: previewMerge(inputs.contents, merged, { maxChars: inputs.maxChars }) };
    } finally {
      mergeLock = false;
    }
  });

  // 备份进 memory/.history/ 后移除——条目变少、信息不减。落盘前先过预演（C7）：长度异常 / 超预算 → 拒绝；响应带回预演摘要
  app.post('/api/memory/merge', async (request, reply) => {
    if (mergeLock) return reply.status(409).send({ error: '合并正在进行中，请稍后再试' });
    mergeLock = true;
    try {
    const inputs = await readMergeInputs((request.body || {}) as { names?: string[]; target?: string; maxChars?: unknown }, reply);
    if ('error' in inputs) return inputs.error;
    const { svc, uniq, target, contents, maxChars } = inputs;

    // LLM 全保留合并（仅整理结构，不丢事实）+ 预演报告（长度兜底 / 预算 / 覆盖检查）。
    // 带 merged = 落盘"预演看过的那一稿"：不再调模型，免得落盘的和预演的不是同一份（模型每次给的稿子未必一样）
    let merged: string;
    const drafted = (request.body as { merged?: unknown } | null)?.merged;
    if (typeof drafted === 'string' && drafted.trim()) {
      merged = drafted.trim();
    } else {
      try {
        const res = await (await mergeLlm()).chat({ messages: [{ role: 'user', content: buildMergePrompt(contents) }], maxTokens: 8000 });
        merged = String(res.content ?? '').trim();
      } catch (err: any) {
        return reply.status(502).send({ error: `LLM 合并失败: ${err?.message ?? err}` });
      }
    }
    const preview = previewMerge(contents, merged, { maxChars });
    if (preview.verdict === 'reject') {
      return reply.status(502).send({ error: `${preview.problems.join('；')}，已拒绝写盘——请重试或手动合并`, preview });
    }

    // 落盘：所有参与文件先备份进 .history/，目标写入合并体，其余删除，并留一份可撤销的合并清单
    const { removed } = commitMerge(svc, uniq, target, merged);
    return { merged: target, mergedChars: merged.length, removed, backupDir: '.history/', preview };
    } finally {
      mergeLock = false;
    }
  });

  // 撤销最近一次合并（手动合并与自动整理都算）：被并入的文件从备份恢复，目标文件回到合并前
  app.post('/api/memory/merge/undo', async (_request, reply) => {
    if (mergeLock) return reply.status(409).send({ error: '合并正在进行中，请稍后再试' });
    mergeLock = true;
    try {
      return undoLastMerge(service());
    } finally {
      mergeLock = false;
    }
  });

  // 人工盖章通道：把一条记忆标为"用户已确认"（只动头部标记，正文不变）。
  // 模型侧的 memory_review 必须经人工审批才能生效；这里是人不经过模型、直接确认的入口
  app.post('/api/memory/review', async (request, reply) => {
    const body = (request.body || {}) as { name?: string };
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return reply.status(400).send({ error: '缺少 name' });
    const svc = service();
    if (!svc.exists(name)) return reply.status(404).send({ error: `记忆文件不存在: ${name}` });
    if (!svc.setTrust(name, 'reviewed')) return reply.status(400).send({ error: `无法标记: ${name}` });
    return { reviewed: svc.sanitizeName(name), trust: 'reviewed' };
  });

  app.get('/api/memory/:name', async (request, reply) => {
    const { name } = request.params as any;
    const r = service().read(name);
    if (!r) return reply.status(404).send({ error: '记忆文件不存在' });
    return { name: service().sanitizeName(name), content: r.content, truncated: r.truncated, size: r.size };
  });

  // 写入接口不得抬高信任级别：正文头部自称"已审"无效，只有上面的人工确认通道能升。
  // （实测：此前往头部写一句 trust: reviewed，一条没核实的内容就成了"已审"）
  app.put('/api/memory/:name', async (request, reply) => {
    const { name } = request.params as any;
    const body = (request.body || {}) as { content?: string };
    if (typeof body.content !== 'string') {
      return reply.status(400).send({ error: '缺少 content' });
    }
    try {
      const w = service().write(name, body.content, { noEscalation: true });
      return { written: w.name, bytes: w.bytes, truncated: w.truncated };
    } catch (err: any) {
      return reply.status(400).send({ error: err?.message ?? '写入失败' });
    }
  });

  app.delete('/api/memory/:name', async (request, reply) => {
    const { name } = request.params as any;
    const svc = service();
    const safe = svc.sanitizeName(name);
    const { unlinkSync, existsSync } = await import('fs');
    const { join, basename } = await import('path');
    const abs = join(svc.dirPath, safe ?? '');
    if (!safe || !existsSync(abs)) return reply.status(404).send({ error: '记忆文件不存在' });
    // 删除前先备份进 .history/（整理、改写都先备份，删除不该是例外）；备份不了就拒绝删除
    const backup = svc.backup(safe);
    if (!backup) return reply.status(500).send({ error: '备份失败，未删除（宁可删不掉，不可删了找不回）' });
    unlinkSync(abs);
    return { success: true, deleted: safe, backup: basename(backup) };
  });
}
