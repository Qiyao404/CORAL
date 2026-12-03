import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 删除记忆文件前先进 .history/（2026-12-03）。
 * 此前 DELETE /api/memory/:name 直接 unlink——删了就找不回来；而整理、改写都会先备份，删除是唯一例外。
 * 备份失败时拒绝删除（宁可删不掉，不可删了找不回）。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-mem-del-'));
process.env.DATABASE_PATH = join(tmp, 'test.db');
process.env.MEMORY_DIR = join(tmp, 'memory');

const Fastify = (await import('fastify')).default;
const { registerMemoryRoutes } = await import('../memory.routes.js');
const { platformConfig } = await import('../../services/config.js');
const { MemoryService } = await import('../../services/memory-service.js');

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

describe('删除记忆前先备份', () => {
  it('正常删除：文件消失，.history/ 里多一份原样备份，响应里带备份文件名', async () => {
    const svc = new MemoryService(memDir);
    svc.write('gone.md', '# 要删的\n- 内容一条');
    const res = await app.inject({ method: 'DELETE', url: '/api/memory/gone.md' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.deleted).toBe('gone.md');
    expect(String(body.backup)).toContain('--gone.md');
    expect(existsSync(join(memDir, 'gone.md'))).toBe(false);
    const backups = readdirSync(join(memDir, '.history')).filter((f) => f.endsWith('--gone.md'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(memDir, '.history', backups[0]), 'utf-8')).toContain('内容一条');
  });

  it('不存在的文件 → 404', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/api/memory/never-existed.md' });
    expect(res.statusCode).toBe(404);
  });

  it('备份做不了 → 拒绝删除，文件原样保留', async () => {
    const svc = new MemoryService(memDir);
    svc.write('keep.md', '# 不能丢\n- 内容一条');
    // 让备份失败（Windows 上靠目录权限不可靠，直接对 backup 打桩）
    const spy = vi.spyOn(MemoryService.prototype, 'backup').mockReturnValue(null);
    try {
      const res = await app.inject({ method: 'DELETE', url: '/api/memory/keep.md' });
      expect(res.statusCode).toBe(500);
      expect(res.json().error).toContain('备份');
      expect(existsSync(join(memDir, 'keep.md'))).toBe(true);
      expect(readFileSync(join(memDir, 'keep.md'), 'utf-8')).toContain('内容一条');
    } finally {
      spy.mockRestore();
    }
  });
});
