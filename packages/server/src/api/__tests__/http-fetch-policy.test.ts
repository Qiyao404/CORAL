import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 设置页的联网访问策略（2026-12-17）：联网工具默认不访问本机 / 内网地址，用户可以
 * ① 整类放开 ② 按主机加白名单。GET / PUT /api/settings/http-fetch，落盘 data/http-fetch-policy.json。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-http-policy-'));
process.env.DATABASE_PATH = join(tmp, 'test.db');

const Fastify = (await import('fastify')).default;
const { registerOpsRoutes } = await import('../ops.routes.js');
const { HttpFetchPolicyService, DEFAULT_HTTP_FETCH_POLICY, normalizeAllowedHost, getHttpFetchPolicy, setHttpFetchPolicyForTests } = await import('../../services/http-fetch-policy.js');
const { dirname } = await import('path');

let app: ReturnType<typeof Fastify>;
let policyPath: string;

beforeAll(async () => {
  policyPath = join(dirname(process.env.DATABASE_PATH as string), 'http-fetch-policy.json');
  app = Fastify();
  registerOpsRoutes(app, {} as any, {} as any);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe('联网访问策略：服务', () => {
  it('默认：不放行本机 / 内网，白名单为空；文件不存在时用默认值', () => {
    const svc = new HttpFetchPolicyService(tmp);
    expect(svc.get()).toEqual({ allowPrivate: false, allowedHosts: [] });
    expect(DEFAULT_HTTP_FETCH_POLICY).toEqual({ allowPrivate: false, allowedHosts: [] });
  });

  it('保存后落盘，重新读取得到同样的值', () => {
    const svc = new HttpFetchPolicyService(tmp);
    svc.set({ allowPrivate: false, allowedHosts: ['localhost:11434', 'NAS.local'] });
    const again = new HttpFetchPolicyService(tmp).get();
    expect(again).toEqual({ allowPrivate: false, allowedHosts: ['localhost:11434', 'nas.local'] });
    expect(JSON.parse(readFileSync(policyPath, 'utf-8')).allowedHosts).toEqual(['localhost:11434', 'nas.local']);
  });

  it('文件损坏或缺字段 → 回到默认值，不抛异常', () => {
    writeFileSync(policyPath, '{ not json', 'utf-8');
    expect(new HttpFetchPolicyService(tmp).get()).toEqual(DEFAULT_HTTP_FETCH_POLICY);
    writeFileSync(policyPath, JSON.stringify({ allowPrivate: 'yes' }), 'utf-8');
    expect(new HttpFetchPolicyService(tmp).get()).toEqual(DEFAULT_HTTP_FETCH_POLICY);
  });

  it('主机条目会被规范化：去空白、转小写；不合法的条目被丢弃', () => {
    expect(normalizeAllowedHost('  LocalHost:11434 ')).toBe('localhost:11434');
    expect(normalizeAllowedHost('NAS.Local')).toBe('nas.local');
    expect(normalizeAllowedHost('http://localhost:3001')).toBeNull();
    expect(normalizeAllowedHost('localhost:99999')).toBeNull();
    expect(normalizeAllowedHost('localhost/path')).toBeNull();
    expect(normalizeAllowedHost('*.local')).toBeNull();
    expect(normalizeAllowedHost('')).toBeNull();
    expect(normalizeAllowedHost('[::1]:3001')).toBe('[::1]:3001');
  });

  it('set 只改传入的字段；非法条目不落盘；去重', () => {
    const svc = new HttpFetchPolicyService(tmp);
    rmSync(policyPath, { force: true });
    const saved = svc.set({ allowedHosts: ['localhost:11434', 'http://bad', 'LOCALHOST:11434'] });
    expect(saved).toEqual({ allowPrivate: false, allowedHosts: ['localhost:11434'] });
    const next = svc.set({ allowPrivate: true });
    expect(next).toEqual({ allowPrivate: true, allowedHosts: ['localhost:11434'] });
  });
});

describe('联网访问策略：接口', () => {
  it('GET 返回当前策略（文件不存在时是默认值）', async () => {
    rmSync(policyPath, { force: true });
    const res = await app.inject({ method: 'GET', url: '/api/settings/http-fetch' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ allowPrivate: false, allowedHosts: [] });
  });

  it('PUT 保存并返回保存后的值', async () => {
    const res = await app.inject({ method: 'PUT', url: '/api/settings/http-fetch', payload: { allowPrivate: false, allowedHosts: ['localhost:11434'] } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ allowPrivate: false, allowedHosts: ['localhost:11434'] });
    const get = await app.inject({ method: 'GET', url: '/api/settings/http-fetch' });
    expect(get.json()).toEqual({ allowPrivate: false, allowedHosts: ['localhost:11434'] });
  });

  it('PUT 传入的类型不对 → 400', async () => {
    const bad = await app.inject({ method: 'PUT', url: '/api/settings/http-fetch', payload: { allowPrivate: 'yes' } });
    expect(bad.statusCode).toBe(400);
    const badList = await app.inject({ method: 'PUT', url: '/api/settings/http-fetch', payload: { allowedHosts: 'localhost' } });
    expect(badList.statusCode).toBe(400);
  });

  it('设置保存后，出站检查读到的那一份策略立刻跟着变（不用重启）', async () => {
    rmSync(policyPath, { force: true });
    setHttpFetchPolicyForTests(null);   // 清掉缓存，下一次从文件读
    expect(getHttpFetchPolicy()).toEqual(DEFAULT_HTTP_FETCH_POLICY);
    await app.inject({ method: 'PUT', url: '/api/settings/http-fetch', payload: { allowedHosts: ['localhost:11434'] } });
    expect(getHttpFetchPolicy()).toEqual({ allowPrivate: false, allowedHosts: ['localhost:11434'] });
    await app.inject({ method: 'PUT', url: '/api/settings/http-fetch', payload: { allowPrivate: true } });
    expect(getHttpFetchPolicy()).toEqual({ allowPrivate: true, allowedHosts: ['localhost:11434'] });
    // 没有保存过的字段保持原值（只改传入的字段）
    expect(new HttpFetchPolicyService(tmp).get()).toEqual({ allowPrivate: true, allowedHosts: ['localhost:11434'] });
  });

  it('不经接口、直接改文件：下一次读取就是新值（另一个进程改的也跟得上）', () => {
    rmSync(policyPath, { force: true });
    setHttpFetchPolicyForTests(null);
    expect(getHttpFetchPolicy()).toEqual(DEFAULT_HTTP_FETCH_POLICY);   // 文件不存在：默认值
    writeFileSync(policyPath, JSON.stringify({ allowPrivate: true, allowedHosts: [] }), 'utf-8');
    expect(getHttpFetchPolicy()).toEqual({ allowPrivate: true, allowedHosts: [] });
    // 换成大小不同的内容：即使文件系统的时间精度不高，也能看出文件变了
    writeFileSync(policyPath, JSON.stringify({ allowPrivate: false, allowedHosts: ['localhost:11434', 'nas.local'] }, null, 2), 'utf-8');
    expect(getHttpFetchPolicy()).toEqual({ allowPrivate: false, allowedHosts: ['localhost:11434', 'nas.local'] });
    rmSync(policyPath, { force: true });
    expect(getHttpFetchPolicy()).toEqual(DEFAULT_HTTP_FETCH_POLICY);   // 文件被删：回到默认值
  });
});
