import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * coral doctor 看的路径（2026-12-25）：以前写死"<仓库根>/data/coral.db"与"<仓库根>/skills"，不看 .env 里的
 * DATABASE_PATH / SKILLS_DIR / PORT——服务实际用的在别处时，自检查的是另一份。
 * 现在和启动时同一套解析：从 packages/server 往上找项目根 → 读那一份 .env → 按它算。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-doctor-paths-'));
process.env.DATABASE_PATH = join(tmp, 'test.db');
const { resolveDoctorPaths } = await import('../doctor.js');
const { dataDirVerdict } = await import('../../services/config.js');

afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

/** 造一个项目：带 workspaces 的 package.json；可选一份 .env */
const makeProject = (name: string, dotEnv?: string) => {
  const root = join(tmp, name);
  const serverRoot = join(root, 'packages', 'server');
  mkdirSync(serverRoot, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'some-app', workspaces: ['packages/*'] }), 'utf8');
  if (dotEnv !== undefined) writeFileSync(join(root, '.env'), dotEnv, 'utf8');
  return { root, serverRoot };
};

describe('resolveDoctorPaths：自检看的路径 = 服务启动时用的路径', () => {
  it('没有 .env → 项目根下的 data/coral.db 与 skills，端口 3001', () => {
    const p = makeProject('plain');
    expect(resolveDoctorPaths(p.serverRoot, {})).toMatchObject({
      serverRoot: p.serverRoot, repoRoot: p.root, dataDir: join(p.root, 'data'), dbPath: join(p.root, 'data', 'coral.db'),
      skillsDir: join(p.root, 'skills'), port: 3001,
    });
  });

  it('.env 里写了 DATABASE_PATH / SKILLS_DIR / PORT（相对路径按项目根算）→ 自检跟着走', () => {
    const p = makeProject('with-env', 'DATABASE_PATH=./storage/mine.db\nSKILLS_DIR=./my-skills\nPORT=4321\n');
    expect(resolveDoctorPaths(p.serverRoot, {})).toMatchObject({
      dataDir: join(p.root, 'storage'), dbPath: join(p.root, 'storage', 'mine.db'), skillsDir: join(p.root, 'my-skills'), port: 4321,
    });
  });

  it('调用方自己的环境变量优先于 .env（和启动时一样：已有的键不被 .env 覆盖）；绝对路径原样用', () => {
    const p = makeProject('env-wins', 'DATABASE_PATH=./from-dotenv.db\nPORT=4321\n');
    const abs = join(tmp, 'abs', 'a.db');
    expect(resolveDoctorPaths(p.serverRoot, { DATABASE_PATH: abs, PORT: '9999' })).toMatchObject({
      dbPath: abs, dataDir: join(tmp, 'abs'), port: 9999,
    });
  });

  it('serverRoot 不在项目里 → 和服务一样把当前目录当根（此时启动会被拒绝，结论带在结果里）', () => {
    const serverRoot = join(tmp, 'nowhere', 'packages', 'server');
    mkdirSync(serverRoot, { recursive: true });
    const r = resolveDoctorPaths(serverRoot, {});
    expect(r.repoRoot).toBe(serverRoot);
    expect(r.dbPath).toBe(join(serverRoot, 'data', 'coral.db'));
    expect(r.resolution.projectRoot).toBeNull();
    expect(dataDirVerdict(r.resolution)).toBe('refuse');
    expect(resolveDoctorPaths(serverRoot, { DATABASE_PATH: join(tmp, 'explicit.db') })).toMatchObject({ dbPath: join(tmp, 'explicit.db') });
    expect(dataDirVerdict(resolveDoctorPaths(serverRoot, { DATABASE_PATH: join(tmp, 'explicit.db') }).resolution)).toBe('ok');
  });

  it('默认不带参数：按当前工作目录算（coral doctor 的用法），不抛', () => {
    expect(() => resolveDoctorPaths(undefined, { DATABASE_PATH: join(tmp, 'cwd.db') })).not.toThrow();
  });
});
