/**
 * 测试反模式体检（只读）：按类型扫现有测试，给出可疑用例的数量与位置。
 * 只报数、不改文件；每一类都可以有"合理的例外"，结论要人看。
 *
 *   npx tsx scripts/test-antipatterns.mts            汇总
 *   npx tsx scripts/test-antipatterns.mts --list N   列出第 N 类的每一处
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const ROOT = process.cwd();
const listIndex = process.argv.includes('--list') ? Number(process.argv[process.argv.indexOf('--list') + 1]) : null;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '.git' || name === 'public') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(test|spec)\.(ts|tsx|mts|mjs)$/.test(name)) out.push(p);
  }
  return out;
}

interface Rule {
  n: number;
  name: string;
  why: string;
  /** 返回每一处的说明（空数组 = 干净） */
  scan: (text: string) => string[];
}

const rules: Rule[] = [
  {
    n: 1, name: '测试里等真实时间（≥ 1 秒的固定等待）', why: '慢，机器一卡就飘；与时间有关的逻辑应该把时钟钉住',
    scan: t => [...t.matchAll(/setTimeout\(\s*r\s*,\s*(\d{4,})\s*\)/g)].filter(m => Number(m[1]) >= 1000).map(m => `等待 ${m[1]} 毫秒`),
  },
  {
    n: 2, name: '钉死的大数字（集合长度 / 数量 ≥ 10 的相等断言）', why: '数量一变就红，却说明不了行为对不对；要盯的是"在不在、对不对"',
    scan: t => [...t.matchAll(/(toHaveLength|\.length\)\.toBe)\((\d{2,})\)/g)].filter(m => Number(m[2]) >= 10).map(m => `等于 ${m[2]}`),
  },
  {
    n: 3, name: '只有"替身被调用过"这一种断言', why: '调用了不等于做对了；至少要有一条对着行为（返回值 / 落盘 / 状态）',
    scan: (t) => {
      const has = (re: RegExp) => re.test(t);
      const onlyMocks = has(/expect\([^)]*(mock|spy|vi\.fn|toHaveBeenCalled)/) && !has(/toEqual\(|toStrictEqual\(|toBe\(|toMatchObject\(|toContain\(|to.throw|rejects/);
      return onlyMocks ? ['断言全是"被调用过"'] : [];
    },
  },
  {
    n: 4, name: '宽泛的关键词断言（单个 error / fail / 成功 / 失败）', why: '换一句文案就红，或者什么都不查也能绿；要断言具体的行为与原因',
    scan: t => [...t.matchAll(/to(Match|Contain)\(\s*(['"`])(error|fail|failed|成功|失败|ok)\2\s*\)/g)].map(m => `关键词 ${m[3]}`),
  },
  {
    n: 5, name: '没有任何断言的用例文件', why: '跑过不等于测过',
    scan: t => (/\b(it|test)\(/.test(t) && !/expect\(|assert\b|throws\(/.test(t)) ? ['文件里没有断言'] : [],
  },
  {
    n: 6, name: '读源码文本当覆盖（readFileSync 源文件 + toContain）', why: '只能证明"字符串还在"，证明不了接线在运行时真的生效；装配检查可以有，但要写明只是装配检查',
    scan: t => (/readFileSync\([^)]*(index|routes|engine|service)[^)]*\.ts['"`]/.test(t) && /toContain\(/.test(t)) ? ['读源码文本做断言'] : [],
  },
  {
    n: 7, name: '遗留的 .only / .skip', why: '.only 会让整套测试只剩一条；.skip 会让坏掉的用例一直沉默',
    scan: t => [...t.matchAll(/\b(it|test|describe)\.(only|skip)\(/g)].map(m => `${m[1]}.${m[2]}`),
  },
  {
    n: 8, name: '碰数据库 / 数据目录却没有自己指到临时目录', why: '写到真实数据目录 = 事故（统一前置文件会把默认值指到临时目录，这里是双保险）',
    scan: (t) => {
      const touches = /store\/db\.js|store\/index\.js|services\/config\.js|kernel\/run-engine\.js/.test(t);
      return touches && !/DATABASE_PATH/.test(t) ? ['用到数据库 / 配置模块，文件里没有 DATABASE_PATH'] : [];
    },
  },
];

const files = walk(join(ROOT, 'packages')).concat(walk(join(ROOT, 'scripts')).filter(f => !f.endsWith('test-antipatterns.mts')));
const results = rules.map(rule => {
  const hits: Array<{ file: string; notes: string[] }> = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf-8');
    const notes = rule.scan(text);
    if (notes.length > 0) hits.push({ file: relative(ROOT, file).replace(/\\/g, '/'), notes });
  }
  return { rule, hits };
});

if (listIndex !== null) {
  const r = results.find(x => x.rule.n === listIndex);
  if (!r) throw new Error(`没有第 ${listIndex} 类`);
  for (const h of r.hits) console.log(`${h.file}  ${h.notes.join('；')}`);
} else {
  console.log(`扫了 ${files.length} 个测试文件（packages/ 与 scripts/）`);
  for (const { rule, hits } of results) {
    console.log(`${rule.n}. ${rule.name}：${hits.length} 个文件`);
  }
  console.log('看某一类的每一处：npx tsx scripts/test-antipatterns.mts --list N');
}
