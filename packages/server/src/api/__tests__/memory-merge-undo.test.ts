import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 撤销最近一次记忆整理（2026-12-03，第二档）。
 * 整理 = 多个文件合并成一个（设置页手动合并、超量自动整理）。此前整理只能靠手工去 .history 里找回。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-merge-undo-'));
process.env.DATABASE_PATH = join(tmp, 'test.db');
process.env.MEMORY_DIR = join(tmp, 'memory');

const Fastify = (await import('fastify')).default;
const { registerMemoryRoutes } = await import('../memory.routes.js');
const { platformConfig } = await import('../../services/config.js');
const { MemoryService } = await import('../../services/memory-service.js');
const { mergeInto } = await import('../../services/memory-router.js');

let app: ReturnType<typeof Fastify>;
let memDir: string;

beforeAll(async () => {
  memDir = platformConfig.memoryDir;
  app = Fastify();
  registerMemoryRoutes(app);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  rmSync(tmp, { recursive: true, force: true });
});

const longContent = () => ({ content: '# 合并\n' + Array.from({ length: 40 }, (_, i) => `- 第 ${i} 条内容原样保留`).join('\n') });

describe('POST /api/memory/merge/undo', () => {
  it('没有可撤销的整理 → { undone: false }', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/memory/merge/undo' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ undone: false });
  });

  it('整理之后调用接口：被并入的文件回来、目标文件回到整理前；再调一次已无可撤销', async () => {
    const svc = new MemoryService(memDir);
    svc.write('undo-a.md', '# 甲\n- 来自甲的一条');
    svc.write('undo-b.md', '# 乙\n- 来自乙的一条');
    await mergeInto(svc, { chat: async () => longContent() } as any, ['undo-a.md', 'undo-b.md'], 'undo-a.md');
    expect(existsSync(join(memDir, 'undo-b.md'))).toBe(false);

    const res = await app.inject({ method: 'POST', url: '/api/memory/merge/undo' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.undone).toBe(true);
    expect(body.target).toBe('undo-a.md');
    expect(body.restored).toEqual(['undo-b.md']);
    expect(readFileSync(join(memDir, 'undo-b.md'), 'utf-8')).toContain('来自乙的一条');
    expect(readFileSync(join(memDir, 'undo-a.md'), 'utf-8')).toContain('来自甲的一条');
    expect(readFileSync(join(memDir, 'undo-a.md'), 'utf-8')).not.toContain('合并');

    const again = await app.inject({ method: 'POST', url: '/api/memory/merge/undo' });
    expect(again.json()).toEqual({ undone: false });
  });
});
