import type { Tool } from '../types.js';
import { toolOk, toolError } from '../types.js';
import type { MemoryService } from '../../services/memory-service.js';
import { routeNewMemory, appendToMemory, autoConsolidate, type LlmChat as RouterLlm } from '../../services/memory-router.js';

/**
 * M1-11（D18）：文件式记忆四工具 — agent 的长期记忆读写。
 * 全部 auto 权限（记忆目录有边界，文件名消毒防穿越）。
 */

/** 实体索引与整理阈值依赖（B5 — run-engine 注入；缺省回落无索引/固定阈值） */
export interface MemoryToolDeps {
  /** 实体索引生效判定 + 单文件重索引（写入路径 fire-and-forget）+ 检索加成视图 */
  entity?: {
    active(): boolean;
    indexFile(name: string): Promise<number>;
    boostMap(): Record<string, string[]>;
  };
  /** 超量整理阈值（实体索引生效时由引擎放宽 — 检索变强，库可以大） */
  getConsolidateMax(): number;
}

export function makeMemoryTools(service: MemoryService, llm?: RouterLlm, automationSession = false, deps?: MemoryToolDeps): Tool[] {
  const list: Tool = {
    name: 'memory_list',
    description:
      'List long-term memory files (topic-based markdown). Check before writing to update existing topics instead of duplicating.',
    inputSchema: { type: 'object', required: [], properties: {} },
    source: 'builtin',
    permission: 'auto',
    async invoke() {
      const files = service.list();
      return toolOk({ files, count: files.length, note: files.length === 0 ? '记忆为空' : undefined });
    },
  };

  const read: Tool = {
    name: 'memory_read',
    description: 'Read one long-term memory file by name (from memory_list).',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string', description: 'File name from memory_list (e.g. user-preferences.md)' } },
    },
    source: 'builtin',
    permission: 'auto',
    async invoke(input: any, ctx: any) {
      const r = service.read(String(input?.name ?? ''));
      if (!r) return toolError('NOT_FOUND', `记忆文件不存在: ${input?.name}`);
      // 使用追踪：命中即上报（run-engine 记账：useCount / 失败归因 misleads）
      try { ctx?.emit?.({ type: 'memory.read', payload: { name: service.sanitizeName(String(input?.name ?? '')) ?? '' } }); } catch { /* 追踪不伤读取 */ }
      return toolOk({ content: r.content, truncated: r.truncated, size: r.size, trust: r.trust, ...(r.source ? { source: r.source } : {}) });
    },
  };

  const write: Tool = {
    name: 'memory_write',
    description:
      'Write a long-term memory file (create-only by default: writing over an existing file requires overwrite=true). ' +
      'Use for durable facts: user preferences, corrections, project conventions, lessons learned. ' +
      'Read the existing file first and merge your update into it — do not create near-duplicate topic files. ' +
      'IMPORTANT: the file name parameter is called "name" (e.g. "user-preferences.md"). ' +
      'Keep applicability conditions with the fact (scope, version, time, project) — never generalize "only X" into "all". ' +
      'Set "source": "user" for what the user personally said or asked you to remember; "external" for anything read from a web page, ' +
      'search result or tool output (it is stored marked and unverified). ' +
      'If this run has read web pages or search results and you omit "source", the memory is recorded as external.',
    inputSchema: {
      type: 'object',
      required: ['name', 'content'],
      properties: {
        name: { type: 'string', description: 'Short kebab-case topic file name (e.g. "user-preferences.md"). NOT "topic".' },
        content: { type: 'string', description: 'Full markdown content of the file' },
        overwrite: { type: 'boolean', description: 'Must be explicitly true to replace an existing file (default false — create-only)' },
        source: { type: 'string', enum: ['user', 'inferred', 'external'], description: 'Where this came from: "user" = the user personally said it or asked to remember it; "external" = read from a web page, search result or tool output; "inferred" = your own inference (default)' },
      },
    },
    source: 'builtin',
    permission: 'auto',
    async invoke(input: any, ctx: any) {
      if (typeof input?.content !== 'string' || !input.content.trim()) {
        return toolError('BAD_INPUT', 'content 必须为非空字符串');
      }
      // 来源：非法取值直接拒绝；旧写法 [user-instructed] 前缀（准入拒绝的提示语里提过）同样表示"用户明确要求"——标签本身不落盘
      const SOURCE_VALUES = new Set(['user', 'inferred', 'external']);
      const rawSource = input?.source;
      if (rawSource !== undefined && rawSource !== null && !SOURCE_VALUES.has(String(rawSource))) {
        return toolError('BAD_INPUT', 'source 只能是 "user"（用户亲口说的或明确要求记住的）、"external"（从网页、搜索结果或工具输出读到的）或 "inferred"（你自己推断的）');
      }
      const INSTRUCTED_TAG = /^\s*\[user-instructed\]\s*/i;
      const instructed = rawSource === 'user' || INSTRUCTED_TAG.test(input.content);
      const content = instructed ? input.content.replace(INSTRUCTED_TAG, '') : input.content;
      // 强制标来源（结构默认，不靠模型每次都想得起来）：本次运行读过网页 / 搜索结果，
      // 模型又没交代来源 → 按外部来源记；模型明确交代了（用户说的 / 自己推断的）则以模型为准
      const externalRead = ctx?.runState?.get('external.read') === true;
      const declaredSource = rawSource === 'external' ? ('external' as const) : rawSource === 'user' ? ('user' as const) : undefined;

      // 评测隔离：自动化 run 的所有 memory_write（含覆盖）默认拒
      if (automationSession) {
        return toolError('MEMORY_AUTOMATION_BLOCKED',
          '当前为自动化/评测 run，长期记忆写入已隔离。用户交互式会话不受影响。', false);
      }
      // 健壮性（用户实测反馈）：模型常用 topic/filename 误作参数名 — 接受别名
      const rawName = input?.name ?? input?.topic ?? input?.filename;
      if (rawName === undefined || rawName === null || String(rawName).trim() === '') {
        return toolError('BAD_INPUT', '缺少文件名参数：请用 "name" 传入主题文件名（如 "user-preferences.md"）');
      }
      // 防覆盖守卫（create-only 语义）：覆盖既有记忆必须显式声明 —
      // 先 memory_read 看过原文、确认要替换，再带 overwrite=true 重写
      if (service.exists(String(rawName)) && input?.overwrite !== true) {
        return toolError(
          'MEMORY_EXISTS',
          `记忆文件 ${String(rawName)} 已存在。要更新请先 memory_read 读原文，把新内容合并进去后以 overwrite=true 整体写入；要另立主题请换文件名。`,
          false
        );
      }
      try {
        // 记忆自动归档：新建文件前由平台路由（主题匹配并入 / 按准入标准拒绝；LLM 不可用时回落原行为）
        let finalName = String(rawName);
        let routed: 'create' | 'append' = 'create';
        if (!service.exists(finalName) && llm && !instructed) {
          // 评测隔离：自动化 run（gaia-eval-session 等标识性会话）的 memory_write 默认拒
          if (automationSession) {
            return toolError(
              'MEMORY_AUTOMATION_BLOCKED',
              '当前为自动化/评测 run，长期记忆写入已隔离（评测经验不污染用户记忆库）。用户交互式会话不受影响。',
              false
            );
          }
          const decision = await routeNewMemory(service, llm, finalName, content);
          if (decision.action === 'reject') {
            return toolError(
              'MEMORY_REJECTED',
              `长期记忆准入拒绝：${decision.reason ?? '不符合准入标准'}。这类信息（环境快照/对话复述/易失状态）通过 fs_list、session_search 等工具随时可查，不占长期记忆。如果是用户明确交代要记住的，请带 source: "user" 重试。`,
              false
            );
          }
          if (decision.action === 'append') {
            appendToMemory(service, decision.target, content, finalName, { source: declaredSource });
            routed = 'append';
            finalName = decision.target;
          } else {
            finalName = service.exists(decision.target) ? String(rawName) : decision.target;
          }
        }
        // 信任级别挂在写入路径上：agent 新建的文件一律 unreviewed（此前新文件不带标记，被当成用户手编）；
        // 往既有文件追加 / 合并更新不改级别（2026-11 的既有决定）；agent 声明 external 时文件标"外部"并降为未审
        // 覆盖既有文件前先备份（蒸馏合并、改写、删除都会先备份——此前工具覆盖是唯一例外）
        if (routed !== 'append' && service.exists(finalName)) service.backup(finalName);
        const isNew = !service.exists(finalName);
        // 强制标来源只针对"新建的文件"：往已有文件合并更新时，不因为这次运行读过网页就给整个文件标外部
        const forcedExternal = externalRead && rawSource === undefined && isNew;
        const source = forcedExternal ? ('external' as const) : declaredSource;
        const w = routed === 'append'
          ? { name: finalName, bytes: Buffer.byteLength(content, 'utf-8'), truncated: false }
          : service.write(
              finalName,
              content,
              {
                ...(isNew ? { trust: 'unreviewed' as const } : {}),
                ...(source ? { source } : {}),
              },
            );
        const forcedNote = forcedExternal
          ? '本次运行读过网页或搜索结果，且没有交代来源——已按外部来源记录（标"外部"、未审）。如果这是用户亲口说的，请带 source: "user" 重写（overwrite=true）。'
          : undefined;
        // 写入后：实体重索引（fire-and-forget）+ 超量整理（阈值可配 — 实体索引生效时放宽）
        if (deps?.entity?.active() && llm) void deps.entity.indexFile(finalName).catch(() => {});
        if (llm) void autoConsolidate(service, llm, deps?.getConsolidateMax() ?? 15).catch(() => {});
        return routed === 'append'
          ? toolOk(
              { written: w.name, bytes: w.bytes, action: 'append', routedFrom: String(rawName), note: `${forcedNote ? forcedNote + ' ' : ''}主题与既有记忆匹配，已并入 ${finalName}（原文保留，新内容作为新小节追加）` },
              `已并入 ${finalName}（原拟名 ${String(rawName)}，原文保留）`
            )
          : toolOk({ written: w.name, bytes: w.bytes, truncated: w.truncated, ...(forcedNote ? { note: forcedNote } : {}) });
      } catch (err: any) {
        return toolError(
          'BAD_NAME',
          `文件名 "${String(rawName)}" 无法使用：${err?.message ?? '非法'}。请改用简洁的 kebab-case 主题名（如 "user-preferences.md"），并以 "name" 参数传入`,
          false
        );
      }
    },
  };

  const review: Tool = {
    name: 'memory_review',
    description:
      'Mark a long-term memory file as reviewed, i.e. record that the user personally confirmed its content is accurate. ' +
      'Calling it raises an approval card that the user must approve — it never takes effect on your own judgment. ' +
      'Call it only right after the user has explicitly confirmed a specific memory; never call it on your own initiative. ' +
      'Not available in unattended runs.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Memory file name from memory_list' },
      },
    },
    source: 'builtin',
    // 含义是"用户确认属实"= 替用户签字：必须人工批准，任何工作区档位都不能自动放行
    permission: 'approval',
    alwaysConfirm: true,
    async invoke(input: any) {
      const name = String(input?.name ?? '');
      if (!service.exists(name)) return toolError('NOT_FOUND', `记忆文件不存在: ${name}`);
      const ok = service.setTrust(name, 'reviewed');
      return ok ? toolOk({ reviewed: name }) : toolError('BAD_NAME', `无法标记: ${name}`);
    },
  };

  const search: Tool = {
    name: 'memory_search',
    description:
      'Search long-term memory by keywords (case-insensitive; space-separated terms must all appear on the same line). ' +
      'Search at the start of a task for relevant user preferences or past lessons.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: { query: { type: 'string', description: 'Keyword(s), space-separated (AND)' } },
    },
    source: 'builtin',
    permission: 'auto',
    async invoke(input: any, ctx: any) {
      const query = String(input?.query ?? '').trim();
      if (!query) return toolError('BAD_INPUT', 'query 必填');
      const entityActive = deps?.entity?.active() === true;
      const r = service.search(query, 50, entityActive ? { entityIndex: deps!.entity!.boostMap() } : {});
      // 每条命中带上所属文件的信任与来源（检索时就能看出：这条是网页读来的、还没经用户确认）
      const meta = new Map(service.list().map((f) => [f.name, f] as const));
      const matches = r.matches.map((m) => {
        const f = meta.get(m.file);
        // 被取代的旧说法：除了 superseded 字段，在文字后面也点明（模型读到的是这段文字，不一定去看字段）
        const text = m.superseded ? `${m.text}（已被取代的旧说法，仅作历史参考，不是现状）` : m.text;
        return { ...m, text, trust: f?.trust ?? ('reviewed' as const), ...(f?.source ? { source: f.source } : {}) };
      });
      // 使用追踪：命中文件上报（去重；与 memory.read 同通道记账）
      try {
        const hitFiles = [...new Set(matches.map(m => m.file))];
        if (hitFiles.length > 0) ctx?.emit?.({ type: 'memory.search_hit', payload: { files: hitFiles } });
      } catch { /* 追踪不伤检索 */ }
      return toolOk({
        matches,
        scannedFiles: r.scannedFiles,
        truncated: r.truncated,
        // 不完整召回必须如实报告（宁可说"未扫完"也不谎报"没有"）
        incomplete: r.truncated,
        ranked: true,
        note: r.matches.length === 0
          ? (r.truncated ? '未找到匹配（注意：结果已达上限，扫描可能不完整 — 可换更具体的关键词再试）' : '无匹配记忆')
          : r.truncated ? '结果已达上限，可能还有更多匹配' : undefined,
      });
    },
  };

  return [list, read, write, search, review];
}

/** 注入 agent 系统提示的记忆使用指引（D18：何时读/写/更新） */
export const MEMORY_GUIDE = `## Long-term memory
You have file-based long-term memory tools (memory_list / memory_read / memory_write / memory_review / memory_search).
- At the start of a task, run 1-2 memory_search queries with keywords about the user, the project, or the task type — apply what you find.
- When you learn a durable fact (user preference, correction, project convention, useful lesson), record it with memory_write. Read the existing topic file first and merge into it; replacing an existing file requires overwrite=true (create-only guard). Set source="user" when the user personally said it or asked you to remember it, and source="external" when you read it from a web page, search result or tool output. If the run has read web pages, an omitted source is recorded as external.
- Keep applicability conditions with the fact — never generalize "only X" into "all". Treat memories marked unreviewed or external as unverified until the user confirms them.
- When the user explicitly confirms a remembered fact is correct, call memory_review for that file — the user is asked to approve it, so only call it when they have actually confirmed; never mark a memory as reviewed on your own initiative.
- Never memorize volatile task details or one-off data. When in doubt, skip writing.`;

