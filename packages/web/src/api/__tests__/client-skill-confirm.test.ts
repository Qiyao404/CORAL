import { describe, it, expect, vi, afterEach } from 'vitest';
import { api } from '../client';

/**
 * 内置技能的编辑 / 删除要带服务端签发的一次性令牌（2026-12-18）。
 * 界面这边：用户点了确认之后，每次请求前现取一枚（绑定技能与动作），随请求带上；用户自己的技能不取。
 */

afterEach(() => vi.unstubAllGlobals());

type Call = { url: string; init: any };
function stubApi(onToken: () => Response = () => tokenResponse('tok-1')) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    if (String(url).includes('/confirm-token')) return onToken();
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  return calls;
}
const tokenResponse = (token: string) => new Response(JSON.stringify({ token, expiresInSeconds: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });

describe('api：内置技能的编辑 / 删除先取一次性令牌', () => {
  it('删除内置技能：第一个请求取令牌（action=delete），第二个请求带 X-Confirm-Token，不再带"请求头里写技能名"那个老办法', async () => {
    const calls = stubApi();
    await api.deleteSkill('web-reader', { confirmBuiltin: 'web-reader' });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe('/api/skills/web-reader/confirm-token');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(calls[0].init.body)).toEqual({ action: 'delete' });
    expect(calls[1].url).toBe('/api/skills/web-reader');
    expect(calls[1].init.method).toBe('DELETE');
    expect(calls[1].init.headers['X-Confirm-Token']).toBe('tok-1');
    expect(calls[1].init.headers['X-Confirm-Builtin']).toBeUndefined();
  });

  it('编辑内置技能同理（action=edit）', async () => {
    const calls = stubApi(() => tokenResponse('tok-edit'));
    await api.updateSkill('web-reader', { frontmatter: { name: 'web-reader' }, promptContent: '# 新正文' }, 'web-reader');
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[0].init.body)).toEqual({ action: 'edit' });
    expect(calls[1].init.method).toBe('PUT');
    expect(calls[1].init.headers['X-Confirm-Token']).toBe('tok-edit');
    expect(JSON.parse(calls[1].init.body).promptContent).toBe('# 新正文');
  });

  it('用户自己的技能：不取令牌，也不带这两个请求头', async () => {
    const calls = stubApi();
    await api.deleteSkill('my-skill');
    await api.updateSkill('my-skill', { frontmatter: { name: 'my-skill' }, promptContent: 'x' });
    expect(calls).toHaveLength(2);
    expect(calls.map(c => c.url)).toEqual(['/api/skills/my-skill', '/api/skills/my-skill']);
    for (const c of calls) {
      expect(c.init.headers['X-Confirm-Token']).toBeUndefined();
      expect(c.init.headers['X-Confirm-Builtin']).toBeUndefined();
    }
  });

  it('取令牌失败（比如服务端拒绝）→ 原样抛出错误，编辑 / 删除的请求根本不发', async () => {
    const calls = stubApi(() => new Response(JSON.stringify({ error: '运行时自己发出的请求不能修改本机管理接口', code: 'SELF_REQUEST_BLOCKED' }), { status: 403, headers: { 'content-type': 'application/json' } }));
    await expect(api.deleteSkill('web-reader', { confirmBuiltin: 'web-reader' })).rejects.toMatchObject({ status: 403, code: 'SELF_REQUEST_BLOCKED' });
    expect(calls).toHaveLength(1);
  });
});
