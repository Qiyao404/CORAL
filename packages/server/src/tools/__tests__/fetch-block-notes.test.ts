import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpFetchTool, detectChallengePage } from '../builtin/http.js';
import { pdfTextExtractionAvailable } from '../builtin/office-helper.js';
import { makeToolContext } from '../types.js';
import { ensureDocFixtures } from './make-fixtures.js';

/**
 * 抓不到内容时，工具要把原因说清楚——模型据此换路，而不是对着同一个地址空转。
 *
 * 现场：一次调研里 28 条"未完成事项"有一半来自抓取——站点回 202 + 空响应体、状态码 200 但内容是人机验证页、
 * PDF 只回"二进制未回传"、pdf-reader 说明书还让模型用一个 http_fetch 根本没有的参数。
 * 这些都不是能"修好"的抓取（对方就是不给），但每一条都该让模型一眼看出"换来源"，而不是猜。
 * PDF 那一条后来改成了直接提取文字层（2027-01-02）：网上的 PDF 一步读到，不用先下载再读。
 */

const realFetch = (globalThis as any).fetch;
function stubFetch(handler: (url: string, init: any) => Promise<any>) {
  (globalThis as any).fetch = handler as unknown as typeof fetch;
}
afterEach(() => { (globalThis as any).fetch = realFetch; });

const res = (body: BodyInit | null, status: number, type: string) => new Response(body, { status, headers: { 'content-type': type } });
const htmlPage = (body: string, status = 200) => res(body, status, 'text/html; charset=utf-8');
const get = (url: string, extra: Record<string, unknown> = {}) => httpFetchTool.invoke({ url, ...extra }, makeToolContext());
const notesOf = (data: any): string => ((data?.notes ?? []) as string[]).join(' ');

describe('http_fetch — 抓不到内容时的明确提示', () => {
  const hasPdfLib = pdfTextExtractionAvailable();
  let pdfBytes: Buffer;
  beforeAll(async () => {
    const dir = await ensureDocFixtures(join(mkdtempSync(join(tmpdir(), 'coral-fetch-pdf-')), 'fx'));
    pdfBytes = readFileSync(join(dir, 'report.pdf'));
  });

  it.skipIf(!hasPdfLib)('PDF：整份取回、在内存里提取文字层，不落盘；pages 可以只取一页', async () => {
    stubFetch(async () => res(new Uint8Array(pdfBytes), 200, 'application/pdf'));
    const d = (await get('https://x.example.com/report.pdf')).data as any;
    expect(d.binary).toBe(true);
    expect(d.binaryKind).toBe('pdf');
    expect(d.byteLength).toBe(pdfBytes.length); // 前提：整份都拿回来了（不是只有开头一块）
    expect(d.pdf.pages).toBe(3);
    expect(d.pdf.readPages).toBe(3);
    expect(d.text).toContain('Quarterly Report');
    expect(d.text).toContain('## 第 2 页');
    expect(d.note).toBeUndefined();
    expect(notesOf(d)).toContain('第 3 页几乎没有文字');

    stubFetch(async () => res(new Uint8Array(pdfBytes), 200, 'application/pdf'));
    const first = (await get('https://x.example.com/report.pdf', { pages: '1' })).data as any;
    expect(first.pdf.readPages).toBe(1);
    expect(first.text).not.toContain('## 第 2 页');
  });

  it('PDF 残缺、解析不了：说明原因，不假装读到了', async () => {
    const pdf = new Uint8Array([...Buffer.from('%PDF-1.7\n%'), 0x00, 0x01, 0x02, 0x00, 0x00]);
    stubFetch(async () => res(pdf, 200, 'application/pdf'));
    const r = await get('https://x.example.com/list.pdf');
    const d = r.data as any;
    expect(r.ok).toBe(true);
    expect(d.binary).toBe(true);
    expect(d.binaryKind).toBe('pdf');
    expect(String(d.text ?? '')).not.toMatch(/Quarterly|Appendix/); // 编不出没读到的内容
    // 有解析库 → "解析失败"；没有库 → 如实说没有库；连 Python 都没有 → 说明没能提取。三种都不能编内容
    expect(notesOf(d) + String(d.note ?? '')).toMatch(/解析失败|没有读 PDF 文字的库|没能提取文字/);
  });

  it('内容类型没写 pdf、但文件头是 PDF：同样认出来', async () => {
    const pdf = new Uint8Array([...Buffer.from('%PDF-1.4\n'), 0, 1, 2, 0, 0, 0, 0]);
    stubFetch(async () => res(pdf, 200, 'application/octet-stream'));
    const d = (await get('https://x.example.com/download?id=9')).data as any;
    expect(d.binary).toBe(true);
    expect(d.binaryKind).toBe('pdf');
  });

  it('不是 PDF 的二进制：沿用原来的说明，不提 pdf-reader', async () => {
    stubFetch(async () => res(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d]), 200, 'image/png'));
    const d = (await get('https://x.example.com/a.png')).data as any;
    expect(d.binary).toBe(true); // 前提
    expect(d.note).toContain('二进制响应体未回传');
    expect(d.note).not.toContain('pdf-reader');
    expect(d.binaryKind).toBeUndefined();
  });

  it('状态码正常但响应体为空（202）：说明这是空应答，不要重复抓取', async () => {
    stubFetch(async () => res('', 202, 'text/html; charset=utf-8'));
    const r = await get('https://x.example.com/wait');
    const d = r.data as any;
    expect(d.status).toBe(202); // 前提：工具把它当成功
    expect(d.ok).toBe(true);
    expect(notesOf(d)).toContain('响应体为空');
    expect(notesOf(d)).toContain('不要重复抓取');
  });

  it('有内容的 202 不加这条说明', async () => {
    stubFetch(async () => res('{"queued":true}', 202, 'application/json'));
    const d = (await get('https://x.example.com/job')).data as any;
    expect(d.body).toBe('{"queued":true}'); // 前提
    expect(notesOf(d)).not.toContain('响应体为空');
  });

  it('状态码正常但内容是人机验证页：说明并建议换来源', async () => {
    stubFetch(async () => htmlPage('<!doctype html><html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/jsch/v1"></script></body></html>'));
    const r = await get('https://x.example.com/');
    const d = r.data as any;
    expect(d.ok).toBe(true); // 前提：状态码是成功的
    expect(notesOf(d)).toContain('人机验证');
    expect(notesOf(d)).toContain('不要重试');
  });

  it('国产站点的安全验证页（200）同样被认出来', async () => {
    stubFetch(async () => htmlPage('<html><head><title>百度安全验证</title></head><body><p>请完成安全验证</p><div class="vcode-body"></div></body></html>'));
    const d = (await get('https://x.example.com/item')).data as any;
    expect(d.ok).toBe(true);
    expect(d.title).toBe('百度安全验证'); // 前提：页面确实被当成正常页面解析了
    expect(notesOf(d)).toContain('人机验证');
  });

  it('正文里提到验证码的正常页面不被误判', async () => {
    stubFetch(async () => htmlPage('<html><head><title>CAPTCHA - Example Encyclopedia</title></head><body><p>A CAPTCHA is a type of challenge-response test used in computing to determine whether the user is human.</p><p>Many sites put a captcha on their login form.</p></body></html>'));
    const d = (await get('https://x.example.com/captcha')).data as any;
    expect(d.ok).toBe(true);
    expect(String(d.text).length).toBeGreaterThan(40); // 前提：正文确实读到了
    expect(notesOf(d)).not.toContain('人机验证');
  });

  it('被站点拒绝（403）的提示照旧', async () => {
    stubFetch(async () => htmlPage('<html><body><h1>Access denied</h1></body></html>', 403));
    const d = (await get('https://x.example.com/blocked')).data as any;
    expect(d.status).toBe(403); // 前提
    expect(notesOf(d)).toContain('不要重复抓取同一地址');
  });
});

describe('detectChallengePage — 只认质询页的硬特征', () => {
  it('认得出常见的人机验证 / 反爬质询页', () => {
    const pages = [
      '<html><head><title>Just a moment...</title></head><body></body></html>',
      '<html><head><title>Attention Required! | Cloudflare</title></head><body></body></html>',
      '<html><body><script>window._cf_chl_opt = {};</script></body></html>',
      '<html><body><div class="g-recaptcha" data-sitekey="abc"></div></body></html>',
      '<html><head><title>百度安全验证</title></head><body></body></html>',
      '<html><body><p>请拖动滑块完成验证</p></body></html>',
      { title: '安全验证', text: '' },
    ];
    for (const p of pages) expect(detectChallengePage(p as any), JSON.stringify(p)).toBe(true);
  });

  it('普通页面、空内容、只是提到验证码的页面都不算', () => {
    const pages = [
      '',
      '<html><head><title>季度报告</title></head><body><p>正文</p></body></html>',
      '<html><head><title>CAPTCHA - Example Encyclopedia</title></head><body><p>A CAPTCHA is a challenge-response test; many sites add a captcha to their login form.</p></body></html>',
      { title: '验证码的工作原理', text: '本文介绍验证码的来历与破解难度，以及各站点的安全验证机制。' },
      { title: 'Just a moment of silence for the crew', text: '一篇悼文。' },
    ];
    for (const p of pages) expect(detectChallengePage(p as any), JSON.stringify(p)).toBe(false);
  });
});

describe('pdf-reader 说明书与 http_fetch 的实际能力对得上', () => {
  const doc = readFileSync(fileURLToPath(new URL('../../../../../skills/pdf-reader/SKILL.md', import.meta.url)), 'utf8');

  it('不再让模型用 http_fetch 不存在的参数下载', () => {
    expect(doc).toContain('http_fetch'); // 前提：说明书确实让模型用这个工具
    const params = Object.keys((httpFetchTool.inputSchema as { properties: Record<string, unknown> }).properties);
    // 说明书里凡是与 http_fetch 写在同一句里的反引号参数名，必须真的存在（工具自己的名字不算参数）
    const ghost: string[] = [];
    for (const line of doc.split(/\r?\n/)) {
      const at = line.indexOf('http_fetch');
      if (at < 0) continue;
      const sentence = line.slice(at).split(/[。；]/)[0];
      for (const m of sentence.matchAll(/`([a-z]+_[a-z_]+)`/g)) if (m[1] !== 'http_fetch' && !params.includes(m[1])) ghost.push(m[1]);
    }
    expect(ghost).toEqual([]);
  });

  it('网上的 PDF 直接用 http_fetch 提取文字层，工作区的用 file_read，要把文件存下来才用 shell_run', () => {
    expect(doc).toContain('http_fetch');
    expect(doc).toContain('file_read');
    expect(doc).toMatch(/shell_run/);
    expect(doc).toContain('binary: true');
  });

  it('不再教走不通的路（code-exec 读文件、没装的库），也不让模型对着本地文件用 curl', () => {
    expect(doc).not.toContain('PyPDF2');
    expect(doc).toMatch(/不要用 code-exec 读文件/);
    expect(doc).toMatch(/不要对本地文件用 http_fetch 或 curl/);
    // 没有解析库、扫描件、加密：三种读不了的情况都要有说法，而不是让模型去猜
    expect(doc).toMatch(/pip install pypdf/);
    expect(doc).toContain('扫描件');
    expect(doc).toContain('需要密码');
  });
});
