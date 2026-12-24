import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseVitestJson, matchNames, applyMutation, runVitest, REPO_ROOT } from '../../../../scripts/prove.mts';
import { validateManifest, judge, parseCli } from '../../../../scripts/mutate.mts';

/**
 * "证明修复"与"变异验证"两个命令里拿主意的那部分逻辑（2026-12-23）。
 * 这两个命令本身是用来防自欺的，所以它们自己的判定也得有测试盯着：
 * 文件没加载起来不算"红"、清单里点名的用例还绿着就算"存活"、要找的原文出现两次就不许改。
 */

const REPORT = {
  testResults: [
    {
      name: '/repo/packages/server/src/__tests__/a.test.ts', status: 'passed', message: '',
      assertionResults: [
        { fullName: '甲 一', status: 'passed' },
        { fullName: '甲 二', status: 'passed' },
      ],
    },
    {
      name: '/repo/packages/server/src/__tests__/b.test.ts', status: 'failed', message: '',
      assertionResults: [
        { fullName: '乙 一', status: 'passed' },
        { fullName: '乙 二', status: 'failed' },
        { fullName: '乙 三', status: 'skipped' },
      ],
    },
    {
      name: '/repo/packages/server/src/__tests__/c.test.ts', status: 'failed',
      message: 'Error: Cannot find module\n    at /repo/x.ts:1:1',
      assertionResults: [],
    },
  ],
};

describe('读测试报告', () => {
  it('分开"用例失败"与"文件没加载起来"：后者一条用例都没有，是加载失败，不是红', () => {
    const run = parseVitestJson(REPORT);
    expect(run.failed).toEqual(['乙 二']);
    expect(run.passed).toEqual(['甲 一', '甲 二', '乙 一']);   // 跳过的不算通过
    expect(run.ran).toBe(true);
    expect(run.loadError).toContain('__tests__/c.test.ts');
    expect(run.loadError).toContain('Cannot find module');
  });

  it('全部加载成功 → loadError 为 null；报告压根不是报告 → ran 为 false', () => {
    expect(parseVitestJson({ testResults: REPORT.testResults.slice(0, 2) }).loadError).toBeNull();
    expect(parseVitestJson({})).toMatchObject({ ran: false, passed: [], failed: [] });
    expect(parseVitestJson({ testResults: 'x' })).toMatchObject({ ran: false });
  });

  it('名字片段对用例：对上几条是几条，对不上就是 0 条', () => {
    const run = parseVitestJson(REPORT);
    expect(matchNames(run, '乙').failed).toEqual(['乙 二']);
    expect(matchNames(run, '乙').passed).toEqual(['乙 一']);
    expect(matchNames(run, '甲 一')).toEqual({ failed: [], passed: ['甲 一'] });
    expect(matchNames(run, '不存在')).toEqual({ failed: [], passed: [] });
  });
});

describe('把文件改坏一处', () => {
  it('原文恰好出现 1 次才改；找不到（0 次）不改，出现 2 次也不改——由调用方看次数决定', () => {
    const text = 'const a = 1;\nconst b = a + a;\n';
    expect(applyMutation(text, 'const a = 1;', 'const a = 2;')).toEqual({ text: 'const a = 2;\nconst b = a + a;\n', count: 1 });
    expect(applyMutation(text, '没有这句', 'x')).toEqual({ text, count: 0 });
    expect(applyMutation(text, 'a + a', 'b')).toEqual({ text: 'const a = 1;\nconst b = b;\n', count: 1 });
    expect(applyMutation(text, ' a', '')).toMatchObject({ count: 3 });
    expect(applyMutation(text, '', 'x')).toEqual({ text, count: 0 });   // 空的 find 不许把每个字符之间都插一遍
  });
});

describe('变异之后下结论', () => {
  const killed = { ran: true, loadError: null, passed: ['别的'], failed: ['盯住的用例'] };

  it('点名的用例红了 → 杀死', () => {
    expect(judge({ mustRed: ['盯住的用例'] }, killed)).toEqual({ kind: 'killed', redCount: 1 });
  });

  it('点名的用例还绿着 → 存活，并说出是哪几条（哪怕别的用例红了一片）', () => {
    expect(judge({ mustRed: ['盯住的用例', '另一条'] }, { ...killed, failed: ['盯住的用例', '无关的 1', '无关的 2'] }))
      .toEqual({ kind: 'survived', stillGreen: ['另一条'], redCount: 3 });
  });

  it('文件没加载起来 / 没拿到报告 → 无效，不算杀死（被语法错误杀死的测试不算数）', () => {
    expect(judge({ mustRed: ['x'] }, { ran: true, loadError: 'c.test.ts：语法错误', passed: [], failed: [] }))
      .toEqual({ kind: 'invalid', why: 'c.test.ts：语法错误' });
    expect(judge({ mustRed: ['x'] }, { ran: false, loadError: '没有拿到测试报告', passed: [], failed: [] }))
      .toEqual({ kind: 'invalid', why: '没有拿到测试报告' });
  });
});

describe('清单的体检与命令行参数', () => {
  const good = { id: 'a', what: '把守卫去掉', file: 'src/x.ts', find: 'if (guard) ', replace: '', tests: ['src/__tests__/x.test.ts'], mustRed: ['守卫'] };

  it('合格 → 空；缺项、重复 id、没写 mustRed 都点名', () => {
    expect(validateManifest([good, { ...good, id: 'b' }])).toEqual([]);
    const problems = validateManifest([good, { ...good, what: '' }, '不是对象', { ...good, mustRed: [] }, { ...good, file: '' }, { ...good, tests: [] }]);
    // 每一条有问题的都点名：id 重复（后面几条都沿用了 a）、各自缺的那一项
    expect(problems).toEqual([
      '第 2 条：id「a」重复',
      'a：缺 what',
      '第 3 条：不是对象',
      '第 4 条：id「a」重复',
      'a：mustRed 不能为空——不写明哪条必须红，就看不出有没有真的盯住',
      '第 5 条：id「a」重复',
      'a：缺 file',
      '第 6 条：id「a」重复',
      'a：tests 不能为空',
    ]);
  });

  it('默认读 scripts/mutations.json；可以传入别的清单；--only 取逗号分隔的 id', () => {
    expect(parseCli([])).toEqual({ manifest: join(REPO_ROOT, 'scripts', 'mutations.json'), only: [], list: false });
    expect(parseCli(['--only', 'a, b,', '--list'])).toEqual({ manifest: join(REPO_ROOT, 'scripts', 'mutations.json'), only: ['a', 'b'], list: true });
    expect(parseCli(['tmp/m.json']).manifest).toBe(join(dirname(REPO_ROOT), 'tmp', 'm.json'));
  });

  it('仓库里的清单本身是合格的，且每条都点名的必须红的用例', () => {
    const list: unknown = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts', 'mutations.json'), 'utf-8'));
    expect(Array.isArray(list)).toBe(true);
    expect((list as unknown[]).length).toBeGreaterThanOrEqual(10);
    expect(validateManifest(list)).toEqual([]);
  });
});

describe('真的跑一次测试运行器', () => {
  it('在服务端包里跑一个文件、只挑一条用例：拿到结构化结果，红的就是红的', () => {
    const green = runVitest(join(REPO_ROOT, 'packages', 'server'), ['src/__tests__/dep-rules.test.ts', '-t', '写法都认']);
    expect(green.loadError).toBeNull();
    expect(green.passed).toHaveLength(1);
    expect(green.failed).toEqual([]);
  }, 60_000);
});
