import { describe, it, expect } from 'vitest';
import { existsSync } from 'fs';
import { isAbsolute } from 'path';
import { buildSandboxEnv } from '../sandbox-env.js';

const BASE: Record<string, string | undefined> = {
  PATH: '/usr/bin',
  TEMP: '/tmp',
  LLM_API_KEY: 'sk-secret-should-not-leak',
  DATABASE_PATH: './data/coral.db',
  LLM_BASE_URL: 'https://coding.dashscope.aliyuncs.com/v1',
  OPENAI_API_KEY: 'sk-another-secret',
  HTTP_PROXY: 'http://127.0.0.1:7890',
  SYSTEMROOT: 'C:\\Windows',
  CORAL_SKILL_NAME: '宿主同名变量应被覆盖',
};

describe('buildSandboxEnv — 沙箱环境变量白名单（M0-6 / A13）', () => {
  const env = buildSandboxEnv({ name: 'my-skill' }, { taskId: 't1', agentId: 'a1' }, BASE);

  it('机密绝不透传（LLM key / 数据库路径等）', () => {
    expect(env.LLM_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.LLM_BASE_URL).toBeUndefined();
    expect(env.DATABASE_PATH).toBeUndefined();
  });

  it('运行时必需项透传', () => {
    expect(env.PATH).toBe('/usr/bin');
    expect(env.TEMP).toBe('/tmp');
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7890');
    expect(env.SYSTEMROOT).toBe('C:\\Windows');
  });

  it('白名单中存在但 baseEnv 没有的变量不出现', () => {
    expect(env.TMP).toBeUndefined();
    expect(env.APPDATA).toBeUndefined();
  });

  it('代理设置 CORAL_HTTP_PROXY 也透传——http_fetch 读的就是它，自己发请求的技能脚本要能读到同一份设置', () => {
    const withProxy = buildSandboxEnv({ name: 'web-reader' }, { taskId: 't1', agentId: 'a1' }, { ...BASE, CORAL_HTTP_PROXY: 'http://127.0.0.1:22307' });
    expect(withProxy.CORAL_HTTP_PROXY).toBe('http://127.0.0.1:22307');
  });

  it('平台上下文以 CORAL_* 注入并覆盖宿主同名变量；Python 编码强制', () => {
    expect(env.CORAL_SKILL_NAME).toBe('my-skill');
    expect(env.CORAL_TASK_ID).toBe('t1');
    expect(env.CORAL_AGENT_ID).toBe('a1');
    expect(env.PYTHONIOENCODING).toBe('utf-8');
    expect(env.PYTHONUNBUFFERED).toBe('1');
  });

  it('空 baseEnv 也能产出最小可用环境（仅注入项）', () => {
    const minimal = buildSandboxEnv({ name: 'x' }, { taskId: 't', agentId: 'a' }, {});
    expect(Object.keys(minimal).sort()).toEqual(
      ['CORAL_AGENT_ID', 'CORAL_PROXY_MODULE', 'CORAL_SKILL_NAME', 'CORAL_TASK_ID', 'PYTHONIOENCODING', 'PYTHONUNBUFFERED'].sort()
    );
  });

  it('代理组件的位置也递过去：平台自己解析到的那一份（文件存在）——技能装在别处时，从脚本自己的位置往上找不到依赖', () => {
    expect(isAbsolute(env.CORAL_PROXY_MODULE!)).toBe(true);
    expect(existsSync(env.CORAL_PROXY_MODULE!)).toBe(true);
  });

  it('测试专用的接口地址（CORAL_TEST_GITHUB_API_BASE）不透传——真实运行里仓库报告只访问真实的代码托管平台接口', () => {
    const hostHasIt = buildSandboxEnv({ name: 'github-repo-report' }, { taskId: 't', agentId: 'a' }, { ...BASE, CORAL_TEST_GITHUB_API_BASE: 'http://192.0.2.1' });
    expect(hostHasIt.CORAL_TEST_GITHUB_API_BASE).toBeUndefined();
  });

  it('抓正文用的放行名单（CORAL_SEARCH_FETCH_ALLOWED_HOSTS）不透传——真实运行里技能脚本只抓公网，那个变量只给黑盒测试用', () => {
    const hostHasIt = buildSandboxEnv({ name: 'web-search' }, { taskId: 't', agentId: 'a' }, { ...BASE, CORAL_SEARCH_FETCH_ALLOWED_HOSTS: '127.0.0.1:3001' });
    expect(hostHasIt.CORAL_SEARCH_FETCH_ALLOWED_HOSTS).toBeUndefined();
    expect(hostHasIt.CORAL_SEARXNG_URL).toBeUndefined();   // 白名单里的变量照旧：宿主没配就不出现
    // 免登录通道两家的本机桩地址同理：只给黑盒测试用，真实运行里永远是公网地址
    const stubs = buildSandboxEnv({ name: 'web-search' }, { taskId: 't', agentId: 'a' }, { ...BASE, CORAL_SEARCH_TEST_360_URL: 'http://127.0.0.1:3001/so360', CORAL_SEARCH_TEST_DDG_URL: 'http://127.0.0.1:3001/ddg' });
    expect(stubs.CORAL_SEARCH_TEST_360_URL).toBeUndefined();
    expect(stubs.CORAL_SEARCH_TEST_DDG_URL).toBeUndefined();
  });
});
