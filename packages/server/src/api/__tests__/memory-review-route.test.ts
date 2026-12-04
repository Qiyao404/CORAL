import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 设置页"标为已审"的人工通道（2026-12-04）：POST /api/memory/review。
 * memory_review 改成必须人工批准后，人需要一条正式的盖章路径。
 * 同时 GET /api/memory 要如实区分三种状态：带"已审"标记 / 带"未审"标记 / 没有标记的旧文件
 * （默认按已审对待，但并不是人审过的——界面上不能冒充"已审"）。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-memory-review-route-'));
process.env.DATABASE_PATH = join(tmp, 'test.db');
process.env.MEMORY_DIR = join(tmp, 'memory');

const Fastify = (await import('fastify')).default;
const { registerMemoryRoutes } = await import('../memory.routes.js');
const { platformConfig } = await import('../../services/config.js');

let app: ReturnType<typeof Fastify>;
let memDir: string;

beforeAll(async () => {
  memDir = platformConfig.memoryDir;
  mkdirSync(memDir, { recursive: true });
  app = Fastify();
  registerMemoryRoutes(app);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  rmSync(tmp, { recursive: true, force: true });
});

const write = (name: string, text: string) => writeFileSync(join(memDir, name), text, 'utf-8');

describe('POST /api/memory/review', () => {
  it('把指定记忆标为已审：只动头部标记，正文不变', async () => {
    write('review-a.md', '<!-- trust: unreviewed -->\n\n# 偏好\n- 输出用表格\n');
    const res = await app.inject({ method: 'POST', url: '/api/memory/review', payload: { name: 'review-a.md' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ reviewed: 'review-a.md', trust: 'reviewed' });
    const text = readFileSync(join(memDir, 'review-a.md'), 'utf-8');
    expect(text.startsWith('<!-- trust: reviewed -->')).toBe(true);
    expect(text).toContain('- 输出用表格');
    expect(text).not.toContain('unreviewed');
  });

  it('没有标记的旧文件也可以正式标为已审（此前等于默认可信，但没有人审过）', async () => {
    write('review-legacy.md', '# 旧文件\n- 早就记下的内容');
    const res = await app.inject({ method: 'POST', url: '/api/memory/review', payload: { name: 'review-legacy.md' } });
    expect(res.statusCode).toBe(200);
    const text = readFileSync(join(memDir, 'review-legacy.md'), 'utf-8');
    expect(text.startsWith('<!-- trust: reviewed -->')).toBe(true);
    expect(text).toContain('- 早就记下的内容');
  });

  it('文件不存在 → 404；缺 name → 400', async () => {
    const ghost = await app.inject({ method: 'POST', url: '/api/memory/review', payload: { name: 'ghost.md' } });
    expect(ghost.statusCode).toBe(404);
    const noName = await app.inject({ method: 'POST', url: '/api/memory/review', payload: {} });
    expect(noName.statusCode).toBe(400);
  });
});

describe('GET /api/memory — 信任状态如实区分', () => {
  it('trustMarked：带标记的文件为 true；没有标记的旧文件为 false（trust 仍按已审对待）', async () => {
    write('marked-un.md', '<!-- trust: unreviewed -->\n\n# 甲\n- 内容');
    write('marked-rev.md', '<!-- trust: reviewed -->\n\n# 乙\n- 内容');
    write('marked-legacy.md', '# 丙\n- 内容');
    const items = (await app.inject({ method: 'GET', url: '/api/memory' })).json().items as Array<{ name: string; trust: string; trustMarked?: boolean }>;
    const by = Object.fromEntries(items.map(i => [i.name, i]));
    expect(by['marked-un.md']).toMatchObject({ trust: 'unreviewed', trustMarked: true });
    expect(by['marked-rev.md']).toMatchObject({ trust: 'reviewed', trustMarked: true });
    expect(by['marked-legacy.md']).toMatchObject({ trust: 'reviewed', trustMarked: false });
  });
});
