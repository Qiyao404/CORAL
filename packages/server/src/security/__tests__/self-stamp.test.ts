import { describe, it, expect, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  SELF_STAMP_HEADER, SELF_REQUEST_BLOCKED_CODE,
  installSelfRequestGuard, selfStamp, resetSelfStampForTests,
} from '../self-stamp.js';

/**
 * 运行时自我标记（2026-12-17）：模型自带的联网工具够得着本机管理接口——接口没有鉴权，
 * 于是"网页里一段提示词注入 → 模型调本机接口 → 执行命令 / 洗白记忆"这条路是通的。
 * 第一层防护：运行时自己发出的请求带一个进程内随机的标记头，服务端见到"带标记的写请求"一律拒绝。
 * 界面与本机其它程序不会带这个头，所以照常工作。
 */

const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

async function buildApp(onHit?: (method: string) => void): Promise<FastifyInstance> {
  const app = Fastify();
  installSelfRequestGuard(app);
  const handler = async (req: any) => { onHit?.(req.method); return { ok: true, method: req.method }; };
  // GET 路由自动带上 HEAD（Fastify 的行为），所以不单独注册 HEAD
  for (const m of ['GET', ...WRITE_METHODS]) (app as any)[m.toLowerCase()]('/api/x', handler);
  await app.ready();
  return app;
}

afterEach(() => { resetSelfStampForTests(); });

describe('自我标记：进程内随机值', () => {
  it('同一个进程里取到的标记相同、足够长、是十六进制', () => {
    resetSelfStampForTests();
    const a = selfStamp();
    expect(selfStamp()).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{32,}$/);
  });

  it('不是写死的常量：重置之后会变', () => {
    resetSelfStampForTests();
    const a = selfStamp();
    resetSelfStampForTests();
    expect(selfStamp()).not.toBe(a);
  });
});

describe('服务端守卫：带标记的写请求一律拒绝', () => {
  for (const method of WRITE_METHODS) {
    it(`${method} 带${SELF_STAMP_HEADER} → 403 + ${SELF_REQUEST_BLOCKED_CODE}，处理函数没有被调用`, async () => {
      const hits: string[] = [];
      const app = await buildApp(m => hits.push(m));
      try {
        const res = await app.inject({ method, url: '/api/x', headers: { [SELF_STAMP_HEADER]: selfStamp() }, payload: { x: 1 } });
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe(SELF_REQUEST_BLOCKED_CODE);
        expect(hits).toEqual([]);
      } finally { await app.close(); }
    });

    it(`${method} 不带标记 → 放行（界面与本机程序不受影响）`, async () => {
      const app = await buildApp();
      try {
        const res = await app.inject({ method, url: '/api/x', payload: {} });
        expect(res.statusCode).toBe(200);
      } finally { await app.close(); }
    });
  }

  it('读方法带标记也放行（守卫只管写）', async () => {
    const app = await buildApp();
    try {
      for (const method of ['GET', 'HEAD']) {
        const res = await app.inject({ method, url: '/api/x', headers: { [SELF_STAMP_HEADER]: selfStamp() } });
        expect(res.statusCode).toBe(200);
      }
    } finally { await app.close(); }
  });

  it('标记头大小写不敏感', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/x', headers: { 'X-Coral-Self': 'anything' }, payload: {} });
      expect(res.statusCode).toBe(403);
    } finally { await app.close(); }
  });

  it('对照组：没装守卫的应用对带标记的写请求不设防（守卫确实是这段代码带来的）', async () => {
    const app = Fastify();
    const handler = vi.fn(async () => ({ ok: true }));
    app.post('/api/y', handler);
    await app.ready();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/y', headers: { [SELF_STAMP_HEADER]: selfStamp() }, payload: {} });
      expect(res.statusCode).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });
});
