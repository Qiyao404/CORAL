#!/usr/bin/env node
/**
 * M4-3：`coral` CLI — 单命令启动（npx coral / npm start）。
 * 自检：端口占用 / 数据库可写 / 模型配置（缺 key 提示 demo 模式）→ 拉起 server。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, unlinkSync, readFileSync } from 'node:fs';
import { join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:net';

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = join(here, '..');
const distIndex = join(serverRoot, 'dist', 'index.js');

const log = (icon, msg) => console.log(`${icon} ${msg}`);
const fail = (msg) => { console.error(`✗ ${msg}`); process.exit(1); };

/**
 * 与服务同一份配置（2026-12-25）：工作目录换成 packages/server（服务就是这么启动的），加载同一份编译后的配置模块，
 * 读同一份 .env。以前启动器的自检看 packages/server/data、急停命令看仓库根 data/，各看各的；
 * .env 里用 DATABASE_PATH 指到别处时，看的就是另一份。构建产物不在 → null（调用方退回"仓库根 data/"的老取法）。
 */
async function loadServerConfig() {
  const configPath = join(serverRoot, 'dist', 'services', 'config.js');
  if (!existsSync(configPath)) return null;
  const cwd = process.cwd();
  try {
    process.chdir(serverRoot);
    return await import(pathToFileURL(configPath).href);
  } catch {
    return null;
  } finally {
    process.chdir(cwd);
  }
}

// ── 子命令：coral doctor（健康自检，不启动服务）──
if (process.argv[2] === 'doctor') {
  try {
    const doctorPath = join(serverRoot, 'dist', 'cli', 'doctor.js');
    if (!existsSync(doctorPath)) {
      fail(`doctor 模块缺失: ${doctorPath}\n  请先运行: npm run build -w packages/server`);
    }
    const { runDoctor, formatDoctorReport } = await import(`file:///${doctorPath.replace(/\\/g, '/')}`);
    const report = await runDoctor(serverRoot);
    console.log(formatDoctorReport(report));
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    fail(`doctor 执行失败: ${err?.message ?? err}`);
  }
}

// ── 子命令：coral install <source>（技能包安装：npm 包 / git URL / 本地目录）──
// 技能包生态入口：npm:<spec> 走 npm 隔离安装（--ignore-scripts），git/本地目录复用导入器。
// skillsDir 与 dataRoot 同源（仓库根 skills/），安装落盘后文件监控自动热加载。
if (process.argv[2] === 'install') {
  const source = process.argv[3];
  const repoRoot = join(serverRoot, '..', '..');
  if (!source) {
    fail('用法: coral install <npm:包名 | git URL | 本地目录> [--overwrite] [--allow-effect-drop] [--allow-secrets]');
  }
  const overwrite = process.argv.includes('--overwrite');
  // 覆盖已有的技能时，新版清单不许丢掉效果声明（接收模型代码 / 沙箱 / 带回外部内容）；确实要去掉才加这个参数
  const allowEffectDrop = process.argv.includes('--allow-effect-drop');
  // 技能包里有疑似密钥的文件 → 拒收（什么都没写入）；确认是误报才加这个参数
  const allowSecrets = process.argv.includes('--allow-secrets');
  const distImporter = join(serverRoot, 'dist', 'skill-runtime', 'skill-importer.js');
  if (!existsSync(distImporter)) {
    fail(`构建产物缺失: ${distImporter}\n  请先运行: npm run build -w packages/server`);
  }
  try {
    const { importSkills } = await import(`file:///${distImporter.replace(/\\/g, '/')}`);
    const skillsDir = process.env.SKILLS_DIR && isAbsolute(process.env.SKILLS_DIR)
      ? process.env.SKILLS_DIR
      : join(repoRoot, 'skills');
    const reports = await importSkills(source, { skillsDir, overwrite, allowEffectDrop, allowSecrets });
    for (const r of reports) {
      const icon = r.status === 'imported' ? '✓' : r.status === 'skipped' ? '·' : '✗';
      console.log(`${icon} ${r.skillName ?? '—'} → ${r.status}${r.error ? ` — ${r.error}` : ''}`);
      for (const w of r.warnings) console.log(`  ⚠ ${w}`);
    }
    const imported = reports.filter(r => r.status === 'imported').length;
    if (imported > 0) {
      console.log(`\n已安装 ${imported} 个技能 → ${skillsDir}（运行中的服务由文件监控自动热加载）`);
    } else {
      console.log('\n未安装任何技能');
    }
    process.exit(reports.every(r => r.status !== 'failed') ? 0 : 1);
  } catch (err) {
    fail(`install 执行失败: ${err?.message ?? err}`);
  }
}

// ── 子命令：coral pause / resume（ESTOP 急停哨兵）──
// 哨兵在"数据库所在目录"下（服务按 DATABASE_PATH 解析出来的那个目录）。默认就是仓库根 data/
//（此前写到 packages/server/data 曾导致拉闸不生效）；.env 把数据库指到别处时跟着走。
const dataRoot = (await loadServerConfig())?.DATA_DIR?.dataDir ?? join(serverRoot, '..', '..', 'data');
if (process.argv[2] === 'pause') {
  const reason = process.argv.slice(3).join(' ').trim();
  const file = join(dataRoot, 'ESTOP');
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(dataRoot, { recursive: true });
  writeFileSync(file, reason || 'paused by coral pause', 'utf-8');
  console.log(`⏸ 已拉闸（新任务将被拒绝，运行中的不受影响）: ${file}`);
  process.exit(0);
}
if (process.argv[2] === 'resume') {
  const file = join(dataRoot, 'ESTOP');
  const { rmSync, existsSync: exists2 } = await import('node:fs');
  if (exists2(file)) {
    rmSync(file, { force: true });
    console.log('▶ 已解除急停，新任务恢复接收');
  } else {
    console.log('· 当前并未处于急停状态');
  }
  process.exit(0);
}

// ── 子命令：coral compact（数据库一次性压实：checkpoint 去重迁移 + 孤儿清理 + VACUUM；停服/空闲时执行）──
if (process.argv[2] === 'compact') {
  try {
    const compactPath = join(serverRoot, 'dist', 'cli', 'compact.js');
    if (!existsSync(compactPath)) {
      fail(`compact 模块缺失: ${compactPath}\n  请先运行: npm run build -w packages/server`);
    }
    const { runCompact } = await import(`file:///${compactPath.replace(/\\/g, '/')}`);
    await runCompact();
    process.exit(0);
  } catch (err) {
    fail(`compact 执行失败: ${err?.message ?? err}`);
  }
}

// ── 自检 1：构建产物（顺带打印构建身份：哪一版提交、什么时候构建的——和启动后健康接口报的是同一份）──
if (!existsSync(distIndex)) {
  fail(`server 构建产物缺失: ${distIndex}\n  请先运行: npm run build -w packages/server`);
}
let build = null;
try { build = JSON.parse(readFileSync(join(serverRoot, 'dist', 'build-info.json'), 'utf8')); } catch { build = null; }
const buildText = build && typeof build.commit === 'string' && /^[0-9a-f]{7,40}$/.test(build.commit.trim())
  ? `构建 ${build.commit.trim().slice(0, 7)}${build.dirty === true ? '（含未提交的改动）' : ''}${build.builtAt ? ` · ${build.builtAt}` : ''}`
  : '构建身份缺失（构建时没跑 scripts/write-build-info.mjs）';
log('✓', `server 构建产物就绪（${buildText}）`);

// ── 自检 2：端口 ──
const PORT = Number(process.env.PORT || 3001);
const portFree = await new Promise(resolve => {
  const probe = createServer();
  probe.once('error', () => resolve(false));
  probe.once('listening', () => probe.close(() => resolve(true)));
  probe.listen(PORT, '127.0.0.1');
});
if (!portFree) {
  fail(`端口 ${PORT} 已被占用。释放它，或用 PORT=xxxx coral 换端口。`);
}
log('✓', `端口 ${PORT} 可用`);

// ── 自检 3：数据目录（与服务同一套解析；服务会拒绝启动的那种情况，在这里就说明白，不再往下起）──
const serverConfig = await loadServerConfig();
const dataResolution = serverConfig?.DATA_DIR ?? null;
const dataDir = dataResolution?.dataDir ?? join(serverRoot, '..', '..', 'data');
if (dataResolution && typeof serverConfig.dataDirVerdict === 'function'
  && serverConfig.dataDirVerdict(dataResolution, process.env.CORAL_ALLOW_NEW_CWD_DATA === '1') === 'refuse') {
  fail(`按现在的解析，服务会拒绝启动：\n${serverConfig.refusalMessage(dataResolution)}`);
}
try {
  mkdirSync(dataDir, { recursive: true });
  const probe = join(dataDir, '.write-probe');
  closeSync(openSync(probe, 'w'));
  unlinkSync(probe);
  log('✓', `数据目录可写: ${dataDir}${dataResolution ? `（数据库 ${dataResolution.databasePath}）` : ''}`);
} catch (err) {
  fail(`数据目录不可写: ${dataDir}（${err.message}）`);
}

// ── 自检 4：模型配置 ──
const envFile = join(serverRoot, '..', '..', '.env');
const hasEnv = existsSync(envFile);
if (!hasEnv && !process.env.LLM_API_KEY) {
  log('⚠', '未检测到 .env / LLM_API_KEY — 将以演示模式启动（结果带 mock 标记）。');
  log(' ', '配置真实模型：复制 .env.example 为 .env 并填入任意 OpenAI 兼容端点的 Key。');
}

// ── 启动 ──
const args = [...process.argv.slice(2)];
if (!hasEnv && !process.env.LLM_API_KEY && !args.includes('--demo')) {
  args.push('--demo');
}
log('▶', `启动 CORAL（http://127.0.0.1:${PORT}）…`);
const child = spawn(process.execPath, [distIndex, ...args], {
  stdio: 'inherit',
  env: { ...process.env },
  cwd: serverRoot,
});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0))); // 终审 P3：信号终止不以 0 退出
// 终审 P2（本机实证）：Windows 的 SIGINT 是 TerminateProcess 硬杀，handler 不会跑 —
// 控制台 Ctrl+C 事件本就直达子进程，父进程转发反而抢在优雅关闭前打死它
if (process.platform !== 'win32') {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => child.kill(sig));
  }
}
