/**
 * GAIA 官方 validation × CORAL 评测驱动（scripts/gaia-eval.mts）
 *
 * 用法：
 *   npx tsx scripts/gaia-eval.mts --n 30            # 按层级比例抽样（text-only 优先）
 *   npx tsx scripts/gaia-eval.mts --all             # 全部 127 道 text-only 题
 *   npx tsx scripts/gaia-eval.mts --ids <task_id>   # 指定题
 *   npx tsx scripts/gaia-eval.mts --report-only <结果文件> [--with-verdicts] [--comparison <对比逐题记录.json>] [--run-config "<说明>"]
 *                                                  # 只从结果文件重新生成 docs/GAIA.md，不跑评测、不联网
 *                                                  # 公开报告只收录题号 / 层级 / 完成状态 / 是否答对（--with-verdicts）；
 *                                                  # 题面、模型预测、标准答案不进公开文档（--with-details 会被拒绝）
 * 报告口径：accuracy 以全部抽样题为分母（未正常完成计为未答对），与 README 一致；
 * 跑评测只写 data/gaia-report-latest.md（可带 --with-details 的含答案逐题表，本地私有），
 * docs/GAIA.md 只经 --report-only 从选定的结果快照生成。
 *
 * 数据：官方 validation 165 题（L1 53 / L2 86 / L3 26）；首跑聚焦 text-only 127 题
 * （CORAL 无音频/图像通道，38 道附件题中 mp3/jpg/png 必定无法处理；csv/txt/docx/pdf
 *  附件题可跑——用 --with-attachments 纳入，附件注入工作区）
 * 评分：GAIA 官方 normalization（lowercase/去冠词/去标点/空白归一/数值等价）后
 *       exact match——确定性评分，无 judge 模型参与
 * 附件下载：需要环境变量 HF_TOKEN（官方数据集 gated）
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'fs';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import {
  summarizeGaia, formatGaiaReport, toVerdicts, parsePublicReportArgs, leaksPrivateContent, shouldReroll,
  type GaiaComparison, type GaiaRow, type GaiaRunConfig,
} from './gaia-report.mts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
// 默认打日常那个实例；要评一份还没换上去的构建（临时副本里起的实例），用 CORAL_BASE_URL 指过去
const CORAL = process.env.CORAL_BASE_URL ?? 'http://127.0.0.1:3001';
const DATA_DIR = join(tmpdir(), 'gaia-official');
const QUESTIONS = join(DATA_DIR, 'validation.jsonl');

const args = process.argv.slice(2);
const argOf = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const N = Number(argOf('--n') ?? 30);
const IDS = argOf('--ids')?.split(',').map(s => s.trim()).filter(Boolean);
/** 模型路由：指定本批使用的 LLM 配置档案 ID（缺省 = 当前 active 配置） */
const PROFILE = argOf('--profile');
/** 允许沿用与本批配置不同的旧结果（E4）。默认不沿用：换了模型 / 改了提示词的旧结果会重滚，免得一份结果文件里混进两种跑法 */
const ALLOW_MIXED = args.includes('--allow-mixed');
/** 单题限时（分钟；官方基准无时限，此为 harness 自定预算） */
const TIMEOUT_MIN = Number(argOf('--timeout-min') ?? 25);
const ALL = args.includes('--all');
const WITH_ATT = args.includes('--with-attachments');
const PROXY = process.env.EVAL_PROXY ?? 'http://127.0.0.1:22307';
const HF_TOKEN = process.env.HF_TOKEN ?? '';
const CORAL_VERSION: string = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')).version;

// ── 只出报告：不跑评测、不联网、不读题目文件 ──────────────────────────────
const REPORT_ONLY = argOf('--report-only');
if (REPORT_ONLY) {
  // 公开文档的边界先于一切：带答案的逐题内容不许进 docs/GAIA.md
  const publicArgs = parsePublicReportArgs(args);
  if (!publicArgs.ok) {
    console.error(publicArgs.error);
    process.exit(2);
  }
  const file = resolve(REPO_ROOT, REPORT_ONLY);
  const parsed = JSON.parse(readFileSync(file, 'utf-8'));
  const rows: GaiaRow[] = Object.values(parsed);
  const comparison = publicArgs.comparisonFile
    ? (JSON.parse(readFileSync(resolve(REPO_ROOT, publicArgs.comparisonFile), 'utf-8')) as GaiaComparison)
    : undefined;
  const scope = `text-only 题（无附件）· 结果文件快照 ${rows.length} 题`;
  const runConfig = argOf('--run-config') ?? '结果文件未记录运行配置（版本 / 预算 / 限时以当时运行参数为准）';
  const report = formatGaiaReport(summarizeGaia(rows), {
    generatedAt: new Date().toISOString(),
    scope,
    runConfig,
    source: `${REPORT_ONLY}（不随仓库发布）`,
    verdicts: publicArgs.withVerdicts ? toVerdicts(rows) : undefined,
    comparison,
  });
  // 结构性保险：即使上面的白名单字段写错了，也不让题面 / 预测 / 标准答案落到公开文档里
  const leak = leaksPrivateContent(report, rows);
  if (leak) {
    console.error(`拒绝写入 docs/GAIA.md：生成的报告里出现了题目的${leak}`);
    process.exit(2);
  }
  writeFileSync(join(REPO_ROOT, 'docs', 'GAIA.md'), report, 'utf-8');
  console.log(`报告已从 ${REPORT_ONLY} 重新生成 → docs/GAIA.md（${rows.length} 题，答对 ${rows.filter(r => r.correct).length} 题${publicArgs.withVerdicts ? '，含逐题对错' : ''}${comparison ? `，含受控对比 ${comparison.rows.length} 对` : ''}）`);
  process.exit(0);
}

// ── 题目加载 ───────────────────────────────────────────────────────────────

interface Q {
  task_id: string;
  question: string;
  level: string;
  answer: string;
  file_name: string;
  file_path: string;
}

const allQuestions: Q[] = readFileSync(QUESTIONS, 'utf-8')
  .trim().split('\n')
  .map(line => {
    const o = JSON.parse(line);
    return {
      task_id: o.task_id, question: o.question, level: o.level,
      answer: o.answer, file_name: o.file_name ?? '', file_path: o.file_path ?? '',
    };
  });

const runnable = WITH_ATT ? allQuestions : allQuestions.filter(q => !q.file_name);
let selected: Q[];
if (IDS) selected = IDS.map(id => allQuestions.find(q => q.task_id.startsWith(id))).filter((q): q is Q => !!q);
else if (ALL) selected = runnable;
else {
  // 按 L1:L2:L3 = 42:66:19（text-only 的层级比例）分层抽样
  const byLevel = new Map<string, Q[]>();
  for (const q of runnable) byLevel.set(q.level, [...(byLevel.get(q.level) ?? []), q]);
  selected = [];
  for (const [lv, list] of byLevel) {
    const quota = Math.max(1, Math.round(N * list.length / runnable.length));
    selected.push(...list.slice(0, quota));
  }
  selected = selected.slice(0, N + 3);
}

console.log(`GAIA × CORAL：选中 ${selected.length} 题（text-only 池 ${runnable.length} / 全库 ${allQuestions.length}）`);
console.log(`评分：官方 normalization exact match（确定性）\n`);

// ── GAIA 官方评分器（对齐官方 scorer 语义）────────────────────────────────

function normalizeAnswer(s: string): string {
  let t = String(s ?? '').toLowerCase().trim();
  t = t.replace(/\b(a|an|the)\b/g, ' ');            // 去冠词
  t = t.replace(/[,;%€£$]/g, '');                    // 千分位/货币/百分号
  // 去标点（保留数字内的 . 和 /）；连字符转空格（"human-oriented"="human oriented" — 实测发现的评分缺口）
  t = t.replace(/[!?;:_"'`~@#^*(){}\[\]<>|\\]+/g, ' ');
  t = t.replace(/-(?!\d)|(?<!\d)-/g, ' ');           // 非数字间的连字符 → 空格（负号/日期保留）
  t = t.replace(/(?<!\d)[.](?!\d)/g, ' ');           // 非数字间的句点
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

function numeric(v: string): number | null {
  const t = v.replace(/,/g, '').trim();
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return null;
}

function scoreAnswer(pred: string, gold: string): boolean {
  const p = normalizeAnswer(pred);
  const g = normalizeAnswer(gold);
  if (p === g) return true;
  const pn = numeric(p), gn = numeric(g);
  if (pn !== null && gn !== null) return Math.abs(pn - gn) < 1e-6;   // 数值等价（"1,000"="1000"）
  return false;
}

/** 从模型终答提取简短答案（"Final Answer: X" / "最终答案：X" 行 → 末行 → 全文） */
function extractAnswer(final: string): string {
  const text = String(final ?? '').trim();
  // 同时匹配英文和中文的"最终答案"前缀
  const m = text.match(/(?:final answer|最终答案)\s*[:：]\s*(.+)$/im);
  if (m) return stripMarkdown(m[1].trim());
  // 去掉常见前缀后的最后一行（若非空且短）；末行也剥一次中文前缀
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    let l = lines[i].replace(/^[#>*\-\s]+/, '').trim();
    l = l.replace(/^最终答案\s*[:：]\s*/, '').trim();
    l = l.replace(/^#{1,6}\s*(?:answer|答案)\s*[:：]\s*/i, '').trim();
    if (l && l.length <= 80) return stripMarkdown(l);
  }
  return stripMarkdown(text.slice(0, 80));
}

/** 剥离 Markdown 格式标记（## 标题、**加粗**、__下划线__、`code`）——评分口径与 gold 对齐 */
function stripMarkdown(s: string): string {
  return s
    .replace(/^#{1,6}\s*/gm, '')          // 行首标题标记
    .replace(/\*\*(.+?)\*\*/g, '$1')      // 加粗
    .replace(/__(.+?)__/g, '$1')          // 下划线
    .replace(/`([^`]+)`/g, '$1')          // 行内代码
    .replace(/\*(.+?)\*/g, '$1')          // 斜体（在加粗之后处理，避免误伤）
    .trim();
}

// ── CORAL API ──────────────────────────────────────────────────────────────

async function api(path: string, init?: RequestInit): Promise<any> {
  const r = await fetch(`${CORAL}${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path} → ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
  return j;
}

const PROMPT = (q: string) =>
  `${q}\n\n---\nSTRATEGY (follow this tool-first pipeline — you have a full agent platform, use it):\n` +
  `1. ANALYZE: identify what type of answer is needed (number, name, list, comparison). Break into sub-questions if complex.\n` +
  `2. SEARCH: use skill_web-search. Try multiple query formulations if the first fails.\n` +
  `3. READ: for blocked or paywalled URLs, use skill_blocked-page-recovery.\n` +
  `4. EXTRACT: process large documents programmatically with skill_code-exec, not manually.\n` +
  `5. CALCULATE: ALL arithmetic must go through skill_code-exec. Mental math is forbidden.\n` +
  `6. PARALLELIZE: for independent sub-parts, use team_spawn + team_wait.\n` +
  `7. VERIFY: run skill_answer-check before submitting. Re-derive from a different source if possible.\n` +
  `8. If you have relevant skills (skill_research-discipline, skill_agent-reach), consult them for domain-specific methodology.\n` +
  `\nDISCIPLINES:\n` +
  `- Preserve the source's original precision.\n` +
  `- "Mentions X" means the exact phrase in prose text.\n` +
  `- A verified count of zero is valid.\n` +
  `- Use evidence_read for large results, session_search for past experience.\n` +
  `- When quoting or decoding, preserve original spelling exactly.\n` +
  `- If the answer is a number, write digits (not words).\n` +
  `- When the question asks for a specific value (a number, price, date, time), output ONLY that value — do not include the address, item name, or surrounding context it came from.\n` +
  `- Never declare "Cannot be determined" unless you have tried at least 3 different search strategies with different keyword formulations.\n` +
  `\nEnd your reply with a line exactly of the form:\nFinal Answer: <short answer>\n` +
  `The short answer must be only the specific value asked for — a word, number, name, or short phrase. Do not include addresses, explanations, or multiple values.`;

async function ensureWorkspace(dir: string): Promise<string> {
  const existing = await api('/api/workspaces');
  const hit = (existing.items ?? []).find((w: any) => w.name === 'gaia-eval');
  if (hit) return hit.id;
  const created = await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'gaia-eval', dir: dir.split('\\').join('/'), permission: 'auto' }) });
  return created.id;
}

async function downloadAttachment(q: Q, wsDir: string): Promise<void> {
  if (!q.file_name || !q.file_path) return;
  const rel = q.file_path.replace(/^\//, '');
  const url = `https://huggingface.co/datasets/gaia-benchmark/GAIA/resolve/main/2023/validation/${encodeURIComponent(q.file_name)}`;
  const dst = join(wsDir, q.file_name);
  const r = spawnSync('curl', ['-sL', '--max-time', '60', '-x', PROXY, '-H', `Authorization: Bearer ${HF_TOKEN}`, '-o', dst, url], { encoding: 'utf-8' });
  if (r.status !== 0) console.log(`  ⚠ 附件下载失败: ${q.file_name}`);
}

// ── 主流程 ─────────────────────────────────────────────────────────────────

const wsDir = join(REPO_ROOT, 'data', 'gaia-ws');
if (!existsSync(wsDir)) mkdirSync(wsDir, { recursive: true });
const resultsPath = join(REPO_ROOT, 'data', 'gaia-results.json');
const prev: Record<string, any> = existsSync(resultsPath) ? JSON.parse(readFileSync(resultsPath, 'utf-8')) : {};

/** 本批的配置指纹（E4）：提示词模板的哈希 + 模型配置编号——写进每一行结果，续跑时据此判断旧结果能不能沿用 */
const RUN_CONFIG: GaiaRunConfig = {
  profile: PROFILE ?? '(active)',
  promptHash: createHash('sha256').update(PROMPT('')).digest('hex').slice(0, 12),
};

async function main() {
  const wsId = await ensureWorkspace(wsDir);
  let done = 0;
  for (const q of selected) {
    done++;
    const tag = `[${String(done).padStart(2)}/${selected.length}] L${q.level} ${q.task_id.slice(0, 8)}`;
    // 断点续跑（E4）：只沿用"同一种跑法"的旧结果；换了模型 / 改了提示词 / 没有指纹的老结果默认重滚
    const verdict = shouldReroll(prev[q.task_id] as GaiaRow | undefined, RUN_CONFIG, { allowMixed: ALLOW_MIXED });
    if (!verdict.reroll) { console.log(`${tag} 已有结果（${prev[q.task_id].correct ? '✓' : '✗'}；${verdict.reason}）— 跳过`); continue; }
    if (prev[q.task_id]) console.log(`${tag} 旧结果不沿用：${verdict.reason}`);

    rmSync(wsDir, { recursive: true, force: true });
    mkdirSync(wsDir, { recursive: true });
    await downloadAttachment(q, wsDir);

    try {
      const { runId } = await api('/api/runs', {
        method: 'POST',
        // sessionId：让评测 run 作为一个对话出现在 ChatPage 侧栏——用户可实时看到正在跑的题
        body: JSON.stringify({
          goal: PROMPT(q.question), workspaceId: wsId, sessionId: 'gaia-eval-session', budget: { maxSteps: 0, maxTokens: 0 },
          // 模型路由：--profile <id> 指定本 run 的 LLM 配置档案（缺省 = 当前 active）
          ...(PROFILE ? { modelProfileId: PROFILE } : {}),
        }),
      });
      const started = Date.now();
      let result: any = null;
      while (Date.now() - started < TIMEOUT_MIN * 60_000) {  // 单题限时（--timeout-min，官方无硬限）
        await new Promise(r => setTimeout(r, 5000));
        const d = await api(`/api/runs/${runId}`);
        const run = d.run ?? d;
        if (run.status === 'waiting_human') {  // 审批自动批（附件写操作等）
          const resolved = new Set((d.events ?? []).filter((e: any) => e.type === 'tool.approval_resolved').map((e: any) => e.payload?.approvalId));
          for (const e of (d.events ?? []).filter((x: any) => x.type === 'tool.approval_required')) {
            if (resolved.has(e.payload.approvalId)) continue;
            await api(`/api/runs/${runId}/approvals/${e.payload.approvalId}`, { method: 'POST', body: JSON.stringify({ approved: true, scope: 'session' }) });
          }
          continue;
        }
        if (['completed', 'failed', 'cancelled'].includes(run.status)) { result = run; break; }
      }
      if (!result) {
        await api(`/api/runs/${runId}/cancel`, { method: 'POST' }).catch(() => {});
        prev[q.task_id] = { taskId: q.task_id, level: q.level, status: 'timeout', finalStatus: 'timeout', correct: false, extracted: '', gold: q.answer, question: q.question.slice(0, 120), error: '超时', ...RUN_CONFIG };
        writeFileSync(resultsPath, JSON.stringify(prev, null, 2), 'utf-8');
        console.log(`${tag} ⏱ 超时`);
        continue;
      }
      const extracted = extractAnswer(String(result.final_content ?? ''));
      const correct = scoreAnswer(extracted, q.answer);
      prev[q.task_id] = {
        taskId: q.task_id, level: q.level, status: result.status, finalStatus: result.status,
        correct, extracted: extracted.slice(0, 100), gold: q.answer,
        question: q.question.slice(0, 120),
        tokens: (result.tokens_in ?? 0) + (result.tokens_out ?? 0),
        ...(result.error ? { error: String(result.error).slice(0, 150) } : {}),
        ...RUN_CONFIG,
      };
      writeFileSync(resultsPath, JSON.stringify(prev, null, 2), 'utf-8');
      console.log(`${tag} ${correct ? '✓' : '✗'} pred="${extracted.slice(0, 50)}" gold="${q.answer.slice(0, 50)}" tokens=${prev[q.task_id].tokens}${prev[q.task_id].error ? ' ⚠ ' + prev[q.task_id].error : ''}`);
    } catch (e: any) {
      prev[q.task_id] = { taskId: q.task_id, level: q.level, status: 'error', finalStatus: 'error', correct: false, extracted: '', gold: q.answer, question: q.question.slice(0, 120), error: String(e?.message ?? e).slice(0, 200), ...RUN_CONFIG };
      writeFileSync(resultsPath, JSON.stringify(prev, ' ', 2).replace("' '", '  '), 'utf-8');
      console.log(`${tag} ⚠ ERROR ${String(e?.message ?? e).slice(0, 150)}`);
    }
  }

  // ── 汇总 ─────────────────────────────────────────────────────────────
  const rows = Object.values(prev).filter((r: any) => selected.some(s => s.task_id === r.taskId));
  const latest = join(REPO_ROOT, 'data', 'gaia-report-latest.md');
  const summary = summarizeGaia(rows);
  const report = formatGaiaReport(summary, {
    generatedAt: new Date().toISOString(),
    scope: `text-only 题（无附件）· 本次抽样 ${selected.length} 题`,
    runConfig: `CORAL v${CORAL_VERSION} · 预算无上限（maxSteps=0 / maxTokens=0）· 单题限时 ${TIMEOUT_MIN} 分钟 · 工作区 auto 无人值守`,
    source: 'data/gaia-results.json（断点续跑文件，不随仓库发布）',
    details: args.includes('--with-details') ? rows : undefined,
  });
  writeFileSync(latest, report, 'utf-8');
  console.log(`\n=== GAIA accuracy ${(summary.accuracy * 100).toFixed(1)}%（${summary.total} 题，答对 ${summary.correct} 题；未完成 ${summary.notCompleted} 题）=== 报告已写 data/gaia-report-latest.md`);
  console.log('要更新公开的 docs/GAIA.md：npx tsx scripts/gaia-eval.mts --report-only <结果文件> --with-verdicts（只发对错，不发题面与答案）');
}

await main();
