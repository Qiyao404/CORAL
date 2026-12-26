import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

/**
 * 数据目录启动校验（2026-12-25）：启动时先说清"数据在哪"，再决定要不要拒绝。
 * 起因是一次真实事故：脚本从别的目录运行，"当前目录往上找不到项目根"就退回了当前目录，
 * 于是在临时目录里新建了一个空库、还把全部迁移跑了一遍——而真实库早就是老版本了。
 *
 * 只有一种情况拒绝：当前目录不在任何项目里 + 没显式给 DATABASE_PATH + 库文件还不存在（= 要悄悄新建）。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-datadir-'));
process.env.DATABASE_PATH = join(tmp, 'test.db');
const cfg = await import('../config.js');
const { resolveDataDir, dataDirVerdict, dataDirSummary, refusalMessage, assertDataDirIsIntended, findProjectRootOrNull } = cfg;

/** 造一个"项目"：带 workspaces 的 package.json 的目录；`inside` 是它的一个子目录 */
const makeProject = (name: string) => {
  const root = join(tmp, name);
  mkdirSync(join(root, 'packages', 'server'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'some-app', private: true, workspaces: ['packages/*'] }), 'utf8');
  return { root, inside: join(root, 'packages', 'server') };
};
/** 不在任何项目里的目录（临时目录下面没有带 workspaces 的 package.json） */
const nowhere = join(tmp, 'nowhere');
mkdirSync(join(nowhere, 'deep'), { recursive: true });

afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

describe('找项目根', () => {
  it('从起始目录往上找：带 workspaces 的 package.json 所在目录就是根；找不到 → null（不是把起始目录当根）', () => {
    const p = makeProject('proj-find');
    expect(findProjectRootOrNull(p.inside)).toBe(p.root);
    expect(findProjectRootOrNull(join(nowhere, 'deep'))).toBeNull();
  });

  it('本仓库自己：从 packages/server 往上找得到根', () => {
    const serverDir = join(import.meta.dirname, '..', '..', '..');
    const root = findProjectRootOrNull(serverDir);
    expect(root).not.toBeNull();
    expect(existsSync(join(root!, 'package.json'))).toBe(true);
    expect(cfg.PROJECT_ROOT_FOUND).toBe(true);
  });
});

describe('解析数据目录：和启动时用的是同一套方法', () => {
  const p = makeProject('proj-resolve');

  it('在项目里、没给 DATABASE_PATH → 项目根下的 data/coral.db；在项目外 → 起始目录下的 data/coral.db（都算"默认位置"）', () => {
    expect(resolveDataDir(p.inside, {})).toMatchObject({ projectRoot: p.root, explicit: false, databasePath: join(p.root, 'data', 'coral.db'), dataDir: join(p.root, 'data'), exists: false });
    const outside = resolveDataDir(join(nowhere, 'deep'), {});
    expect(outside).toMatchObject({ projectRoot: null, explicit: false, databasePath: join(nowhere, 'deep', 'data', 'coral.db'), dataDir: join(nowhere, 'deep', 'data'), exists: false });
  });

  it('DATABASE_PATH：相对路径按项目根算（项目外就按起始目录算）；绝对路径原样用；给了就算"显式"', () => {
    expect(resolveDataDir(p.inside, { DATABASE_PATH: './db/x.db' })).toMatchObject({ explicit: true, databasePath: join(p.root, 'db', 'x.db'), dataDir: join(p.root, 'db') });
    const abs = join(tmp, 'elsewhere', 'y.db');
    expect(resolveDataDir(join(nowhere, 'deep'), { DATABASE_PATH: abs })).toMatchObject({ explicit: true, databasePath: abs, dataDir: join(tmp, 'elsewhere') });
  });

  it('库文件已经存在 → exists 为真（不是这次要新建的）', () => {
    mkdirSync(join(p.root, 'data'), { recursive: true });
    writeFileSync(join(p.root, 'data', 'coral.db'), 'x', 'utf8');
    expect(resolveDataDir(p.inside, {}).exists).toBe(true);
  });
});

describe('判定：只有"要悄悄新建"才拒绝', () => {
  const outside = resolveDataDir(join(nowhere, 'deep'), {});
  const p = makeProject('proj-verdict');

  it('项目外 + 没显式给 + 库不存在 → 拒绝', () => {
    expect(dataDirVerdict(outside)).toBe('refuse');
  });

  it('在项目里（哪怕是新建库）→ 放行：首装就是这样', () => {
    expect(dataDirVerdict(resolveDataDir(p.inside, {}))).toBe('ok');
  });

  it('显式给了 DATABASE_PATH → 放行：你知道自己在哪建库', () => {
    expect(dataDirVerdict(resolveDataDir(join(nowhere, 'deep'), { DATABASE_PATH: join(tmp, 'new', 'a.db') }))).toBe('ok');
  });

  it('库已经在这儿（之前就在用）→ 放行：不能把老用户的启动拦掉', () => {
    const file = join(nowhere, 'deep', 'data', 'coral.db');
    mkdirSync(join(nowhere, 'deep', 'data'), { recursive: true });
    writeFileSync(file, 'x', 'utf8');
    expect(dataDirVerdict(resolveDataDir(join(nowhere, 'deep'), {}))).toBe('ok');
  });

  it('显式允许在当前目录下新建 → 放行', () => {
    expect(dataDirVerdict(outside, true)).toBe('ok');
  });
});

describe('说明与报错', () => {
  it('一句话说清：数据目录、数据库文件、这个位置是怎么来的、库是不是已存在', () => {
    const p = makeProject('proj-summary');
    const s = dataDirSummary(resolveDataDir(p.inside, {}));
    expect(s).toContain(join(p.root, 'data'));
    expect(s).toContain(join(p.root, 'data', 'coral.db'));
    expect(s).toContain('默认位置');
    expect(s).toContain('还不存在');
    const e = dataDirSummary(resolveDataDir(p.inside, { DATABASE_PATH: join(tmp, 'z.db') }));
    expect(e).toContain('DATABASE_PATH');
    expect(e).toContain('不存在');
    const o = dataDirSummary(outsideSummary());
    expect(o).toContain('当前目录');
  });

  it('拒绝的话：说清在哪、为什么拒、三条出路（回项目里启动 / 指定 DATABASE_PATH / 显式允许）', () => {
    const msg = refusalMessage(outsideSummary());
    expect(msg).toContain(outsideSummary().databasePath);
    expect(msg).toContain('DATABASE_PATH=');
    expect(msg).toContain('CORAL_ALLOW_NEW_CWD_DATA=1');
    expect(msg).toContain('不在任何项目里');
  });

  it('assertDataDirIsIntended：放行时原样返回解析结果；拒绝时抛出的就是那段话', () => {
    const p = makeProject('proj-assert');
    const ok = resolveDataDir(p.inside, {});
    expect(assertDataDirIsIntended(ok, false)).toEqual(ok);
    expect(() => assertDataDirIsIntended(outsideSummary(), false)).toThrow(/CORAL_ALLOW_NEW_CWD_DATA=1/);
    expect(assertDataDirIsIntended(outsideSummary(), true)).toEqual(outsideSummary());
  });
});

function outsideSummary() {
  const d = join(tmp, 'another-nowhere');
  mkdirSync(d, { recursive: true });
  return resolveDataDir(d, {});
}

describe('真实入口：从项目外的目录开库', () => {
  // 起一个真进程，工作目录是一个不在任何项目里的临时目录，把库模块按绝对路径加载——和"在别的目录启动服务"是同一条路
  const REPO = join(import.meta.dirname, '..', '..', '..', '..', '..');
  const entry = pathToFileURL(join(REPO, 'packages', 'server', 'src', 'store', 'db.ts')).href;
  // 子进程的工作目录在仓库外，`--import tsx` 按工作目录解析会找不到——用 tsx 的绝对入口
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const cwd = join(tmp, 'launch-here');
  mkdirSync(cwd, { recursive: true });
  const env = { ...process.env };
  for (const k of ['DATABASE_PATH', 'CORAL_ALLOW_NEW_CWD_DATA', 'MEMORY_DIR']) delete env[k];
  const run = (extra: Record<string, string>) => spawnSync(process.execPath, ['--import', tsxLoader, '--input-type=module', '-e', `const m = await import(${JSON.stringify(entry)}); m.getDb();`], {
    cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 90_000, windowsHide: true,
  });

  it('没给 DATABASE_PATH、库里也没有 → 开库前被拦下：退出码 1、报错里有三条出路，且没有建出任何数据库', () => {
    const r = run({});
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('CORAL_ALLOW_NEW_CWD_DATA=1');
    expect(r.stderr).toContain('DATABASE_PATH=');
    // 前提：这个目录确实不在项目里，否则上面那条是"因为别的原因"退出的
    expect(findProjectRootOrNull(cwd)).toBeNull();
    expect(existsSync(join(cwd, 'data', 'coral.db'))).toBe(false);
    expect(existsSync(join(cwd, 'data'))).toBe(false);
  }, 120_000);

  it('显式给了 DATABASE_PATH → 照常在指定位置建库', () => {
    const target = join(tmp, 'explicit', 'mine.db');
    const r = run({ DATABASE_PATH: target });
    expect(r.status).toBe(0);
    expect(existsSync(target)).toBe(true);
  }, 120_000);

  it('显式允许（CORAL_ALLOW_NEW_CWD_DATA=1）→ 在当前目录下建库', () => {
    const r = run({ CORAL_ALLOW_NEW_CWD_DATA: '1' });
    expect(r.status).toBe(0);
    expect(existsSync(join(cwd, 'data', 'coral.db'))).toBe(true);
  }, 120_000);
});
