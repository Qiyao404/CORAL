import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 进程身份（2026-12-25）：健康接口回答"答话的是哪个进程、什么时候起的、跑的是哪一版构建"。
 * 起因是自己问过"3001 上跑的是不是新构建"——以前只有版本号，版本号没变的时候分不出来。
 * 拿不到的事实一律是 null / "未知"，不猜。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-build-identity-'));
process.env.DATABASE_PATH = join(tmp, 'identity.db');
/** 这份测试文件开始执行的时刻：进程的启动时刻必须早于它 */
const TEST_BEGAN = Date.now();

const { normalizeBuildInfo, loadBuildInfo, processStartedAt, describeBuild } = await import('../build-info.js');
const Fastify = (await import('fastify')).default;
const { registerSystemRoutes } = await import('../../api/system.routes.js');
const { closeDb } = await import('../../store/index.js');
const UNKNOWN = { commit: null, dirty: null, builtAt: null };

describe('构建身份：读 dist/build-info.json，拿不到就说不知道', () => {
  it('字段齐、类型对 → 原样；缺了 / 类型不对 / 不是对象 → 对应那一项是 null（不拿别的值顶替）', () => {
    expect(normalizeBuildInfo({ commit: ' 7f0d10a2bb7532f936f1278310d01946856a568b ', dirty: false, builtAt: '2026-12-25T10:00:00.000Z' }))
      .toEqual({ commit: '7f0d10a2bb7532f936f1278310d01946856a568b', dirty: false, builtAt: '2026-12-25T10:00:00.000Z' });
    expect(normalizeBuildInfo({})).toEqual(UNKNOWN);
    expect(normalizeBuildInfo(null)).toEqual(UNKNOWN);
    expect(normalizeBuildInfo('nope')).toEqual(UNKNOWN);
    expect(normalizeBuildInfo({ commit: 'HEAD', dirty: 'no', builtAt: '昨天' })).toEqual(UNKNOWN);
    // 提交号允许 7~40 位十六进制（浅克隆 / 截短显示）；带 g 前缀的 describe 输出不认
    expect(normalizeBuildInfo({ commit: 'g7f0d10a' }).commit).toBeNull();
    expect(normalizeBuildInfo({ commit: '7f0d10a' }).commit).toBe('7f0d10a');
  });

  it('按"模块所在的目录的上一级"读：dist/services/ → dist/build-info.json；没有这个文件 → 全是 null', () => {
    const servicesDir = join(tmp, 'dist', 'services');
    mkdirSync(servicesDir, { recursive: true });
    const moduleUrl = pathToFileURL(join(servicesDir, 'build-info.js')).href;
    expect(loadBuildInfo(moduleUrl)).toEqual(UNKNOWN);
    writeFileSync(join(tmp, 'dist', 'build-info.json'), JSON.stringify({ commit: '7f0d10a2bb7532f936f1278310d01946856a568b', dirty: true, builtAt: '2026-12-25T10:00:00.000Z' }), 'utf8');
    expect(loadBuildInfo(moduleUrl)).toEqual({ commit: '7f0d10a2bb7532f936f1278310d01946856a568b', dirty: true, builtAt: '2026-12-25T10:00:00.000Z' });
  });

  it('给人看的一句：短提交号 + 有没有未提交的改动；拿不到就说不知道、并说清为什么', () => {
    expect(describeBuild({ commit: '7f0d10a2bb7532f936f1278310d01946856a568b', dirty: false, builtAt: null })).toBe('7f0d10a');
    expect(describeBuild({ commit: '7f0d10a2bb7532f936f1278310d01946856a568b', dirty: true, builtAt: null })).toBe('7f0d10a（含未提交的改动）');
    expect(describeBuild(UNKNOWN)).toBe('未知（源码直接运行，或不在 git 仓库里）');
    // 改动状态拿不到时，只报提交号——不默认说"干净"
    expect(describeBuild({ commit: '7f0d10a2bb7532f936f1278310d01946856a568b', dirty: null, builtAt: null })).toBe('7f0d10a');
  });
});

describe('进程启动时刻：用"现在 − 已经运行的秒数"算，与这个模块什么时候被加载无关', () => {
  it('钉住时钟与运行秒数 → 一个确定的时刻', () => {
    expect(processStartedAt(Date.parse('2026-12-25T10:00:30.000Z'), 12.5)).toBe('2026-12-25T10:00:17.500Z');
    expect(processStartedAt(0, 0)).toBe('1970-01-01T00:00:00.000Z');
  });

  it('不给参数时与真实时钟对得上（误差在几秒以内），且不晚于现在', () => {
    const started = Date.parse(processStartedAt());
    const expected = Date.now() - process.uptime() * 1000;
    expect(Math.abs(started - expected)).toBeLessThan(2000);
    expect(started).toBeLessThanOrEqual(Date.now());
  });
});

describe('健康接口：带上进程号、启动时刻、构建身份', () => {
  let app: ReturnType<typeof Fastify>;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    registerSystemRoutes(app, { listAll: () => [] } as never);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    closeDb();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  it('GET /api/health：原有的字段照旧；多出来的 pid 就是本进程，startedAt 是过去的时刻，build 三个字段都在', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ status: 'healthy', platform: 'CORAL' });
    expect(body.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(body.pid).toBe(process.pid);
    const started = Date.parse(body.startedAt);
    expect(Number.isFinite(started)).toBe(true);
    expect(started).toBeLessThanOrEqual(Date.now());
    // 启动时刻早于"这份测试文件开始执行"的那一刻——它是进程什么时候起的，不是"现在"
    expect(started).toBeLessThanOrEqual(TEST_BEGAN);
    expect(TEST_BEGAN - started).toBeLessThan(60_000 * 10);
    // 测试是直接跑源码，没有 dist/build-info.json → 三项都是 null（不能编一个出来）
    expect(body.build).toEqual(UNKNOWN);
  });
});
