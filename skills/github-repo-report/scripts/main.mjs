#!/usr/bin/env node
/**
 * M4-2 github-repo-report：拉取 GitHub 仓库信息 + 最近提交/发版，产出 Markdown 报告。
 * 零依赖：GitHub REST API（无 token 有 60/h 限额；CORAL_GITHUB_TOKEN 可选注入）。
 *
 * 联网方式与其他自己发请求的技能一致（_lib/proxy-fetch.mjs）：读与 http_fetch 同一份代理设置，跳转逐站查地址。
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import { emitProgress, emitLog, emitArtifact } from '../../_lib/coral-progress.mjs';
import { createProxyFetch, followRedirects, followRefusalText } from '../../_lib/proxy-fetch.mjs';

// 接口地址在真实运行里固定是代码托管平台的公开接口。黑盒测试用 CORAL_TEST_GITHUB_API_BASE 把它指到本机桩上——
// 平台拉起脚本时不传这个变量（sandbox-env.ts 的白名单里没有它），所以真实运行永远是下面的默认值
const API_BASE = process.env.CORAL_TEST_GITHUB_API_BASE ?? 'https://api.github.com';

// 代理要在发第一个请求之前定好；收尾时要关掉（见文件末尾），不然连接会拖住进程不让它退出
const proxy = await createProxyFetch();

const stdin = await new Promise(resolve => {
  let data = '';
  process.stdin.on('data', c => (data += c));
  process.stdin.on('end', () => resolve(data));
});
const payload = JSON.parse(stdin || '{}');
const input = payload.input ?? payload;

async function main() {
  const repo = String(input.repo || '').replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    emitLog(`无效仓库标识: ${repo}（期望 owner/name）`, 'error');
    return { ok: false, error: `无效仓库标识: ${repo}` };
  }

  const headers = {
    'User-Agent': 'CORAL-Agent/2.0 github-repo-report',
    Accept: 'application/vnd.github+json',
    ...(process.env.CORAL_GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.CORAL_GITHUB_TOKEN}` } : {}),
  };

  const gh = async (path) => {
    // 该走代理的走代理通道（代理没生效时就是普通的直连）
    const r = await followRedirects(proxy.request, `${API_BASE}${path}`, { headers, signal: AbortSignal.timeout(30000) });
    if (r.refused) throw new Error(`${path} → ${followRefusalText(r.refused)} — 不跟随`);
    if (!r.response.ok) throw new Error(`${path} → HTTP ${r.response.status}`);
    return r.response.json();
  };

  emitProgress('repo', '拉取仓库信息', { percent: 20 });
  try {
    const info = await gh(`/repos/${repo}`);
    emitProgress('activity', '拉取提交与发版', { percent: 60 });
    const [commits, releases] = await Promise.all([
      gh(`/repos/${repo}/commits?per_page=10`).catch(() => []),
      gh(`/repos/${repo}/releases?per_page=5`).catch(() => []),
    ]);

    emitProgress('write', '生成报告', { percent: 90 });
    const outDir = process.env.CORAL_OUTPUT_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', 'output');
    mkdirSync(outDir, { recursive: true });
    const safe = repo.replace(/[\/:]/g, '_');
    const path = join(outDir, `github-report_${safe}.md`);
    writeFileSync(path, [
      `# ${info.full_name} 仓库报告`,
      '',
      `- 描述: ${info.description ?? '（无）'}`,
      `- Stars: ${info.stargazers_count} | Forks: ${info.forks_count} | Issues: ${info.open_issues_count}`,
      `- 语言: ${info.language ?? '—'} | License: ${info.license?.spdx_id ?? '—'}`,
      `- 最近推送: ${info.pushed_at}`,
      `- 主页: ${info.html_url}`,
      '',
      '## 最近 10 次提交',
      ...commits.map(c => `- **${(c.commit?.message ?? '').split('\n')[0].slice(0, 80)}**（${c.commit?.author?.name}，${String(c.commit?.author?.date).slice(0, 10)}）`),
      '',
      '## 最近发版',
      ...(releases.length ? releases.map(r => `- **${r.tag_name}**（${String(r.published_at).slice(0, 10)}）${(r.name ?? '').slice(0, 60)}`) : ['（无发版或不可见）']),
    ].join('\n'), 'utf-8');
    emitArtifact(`github-report_${safe}.md`, path, 'markdown', { preview: `${info.full_name}: ${info.stargazers_count}★` });
    emitProgress('done', '完成', { percent: 100 });
    return { ok: true, md_path: path, stars: info.stargazers_count, commits: commits.length };
  } catch (err) {
    emitLog(`GitHub API 失败: ${err?.message ?? err}`, 'error');
    return { ok: false, error: `GitHub API 失败: ${err?.message ?? err}` };
  }
}

try {
  console.log(JSON.stringify(await main(), null, 2));
} finally {
  // 写完输出再关代理通道，然后自然退出
  await proxy.close().catch(() => {});
}
