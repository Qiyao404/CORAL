import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';

/**
 * 技能修订提议的"改动说明"（2026-12-21）：用户点采纳之前，平台把能算出来的事实算出来。
 *
 * 背景：一次"平台推荐、用户接受"的技能修订，用户事后说不清改了什么、会有什么影响；那份修订把简介从"备用手段"
 * 改成了"给了网址就用"，还写了脚本并没有的标记。模型在运行时只看得到简介、参数表与安全声明——
 * 所以这里盯住：模型看得到的部分变了没有要说对；清单写了脚本不读的参数要点名；整个过程只读。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-skill-explain-'));
const skillsDir = join(tmp, 'skills');
const NAME = 'demo-reader';
const skillDir = join(skillsDir, NAME);
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 12);

const FRONTMATTER = [
  '---',
  `name: ${NAME}`,
  'version: "1.0.0"',
  'description: "Read a page and extract its main content"',
  'execution_mode: script',
  'script_entry: scripts/main.mjs',
  'brings_external_content: true',
  'input_schema:',
  '  type: object',
  '  properties:',
  '    url:',
  '      type: string',
  '    max_chars:',
  '      type: integer',
  '---',
].join('\n');
const BODY = '# demo\n\n原来的正文，第一步这样做。';
const CURRENT = `${FRONTMATTER}\n\n${BODY}\n`;
/** 改清单里的一个字段：连同它下面缩进的续行一起换成给的内容（多行就传数组）；字段不存在就加在 --- 之前 */
const withField = (text: string, field: string, ...lines: string[]) => {
  const all = text.split('\n');
  const i = all.findIndex(l => l.startsWith(`${field}:`));
  if (i >= 0) {
    let j = i + 1;
    while (j < all.length && /^[ \t]/.test(all[j])) j++;
    all.splice(i, j - i, ...lines);
    return all.join('\n');
  }
  const end = all.lastIndexOf('---');
  all.splice(end, 0, ...lines);
  return all.join('\n');
};
/** 换掉正文（保留结尾的换行，免得把"最后一行是空行"也算成一处改动） */
const withBody = (text: string, body: string) => text.replace(/---\n\n[\s\S]*$/, `---\n\n${body}\n`);
const URL_AND_MAX = ['input_schema:', '  type: object', '  properties:', '    url:', '      type: string', '    max_chars:', '      type: integer'];
const noticeCodes = (r: any) => r.explanation.notices.map((n: any) => n.code);

beforeAll(() => {
  mkdirSync(join(skillDir, 'scripts'), { recursive: true });
  mkdirSync(join(skillDir, '.history'), { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), CURRENT, 'utf-8');
  writeFileSync(join(skillDir, 'scripts', 'main.mjs'), [
    '// 演示脚本：读 url（点号写法）和 max_chars（解构写法）',
    "const { max_chars: maxChars = 0 } = input;",
    "const url = String(input.url ?? '');",
  ].join('\n'), 'utf-8');
  writeFileSync(join(skillDir, '.history', '2026-12-01T00-00-00-000Z.md'), '# 旧版\n', 'utf-8');
  // 技能目录外面的一个文件：草案的脚本入口不许指到它
  writeFileSync(join(tmp, 'outside.mjs'), "const x = input.url;", 'utf-8');
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const { explainSkillChange, MAX_DESCRIPTION_CHARS } = await import('../skill-change-explainer.js');
const explain = (content: string, kind = 'skill_revision', skillName = NAME) => explainSkillChange({ kind, skillName, content }, skillsDir) as any;

describe('模型看得到的部分：变了还是没变，要说对', () => {
  it('只改正文（脚本类技能）：模型看得到的部分没变——这是给人看的说明文字', () => {
    const r = explain(withBody(CURRENT, '# demo\n\n改过的正文。'));
    expect(r.ok).toBe(true);
    expect(r.explanation.modelVisible).toBe(false);
    expect(r.explanation.parts).toEqual({ description: false, inputSchema: false, effects: false, body: true, version: false });
    expect(noticeCodes(r)).toContain('MODEL_VISIBLE_UNCHANGED');
    expect(noticeCodes(r)).not.toContain('MODEL_VISIBLE_CHANGED');
    expect(r.explanation.lines).toEqual({ added: 1, removed: 1 });
  });

  it('改了简介：模型看得到的部分变了；新旧简介都带回去供对照', () => {
    const draft = withField(CURRENT, 'description', 'description: "Use whenever the user gives a URL"');
    const r = explain(draft);
    expect(r.explanation.modelVisible).toBe(true);
    expect(r.explanation.parts.description).toBe(true);
    expect(noticeCodes(r)).toContain('MODEL_VISIBLE_CHANGED');
    expect(r.explanation.before.description).toBe('Read a page and extract its main content');
    expect(r.explanation.after.description).toBe('Use whenever the user gives a URL');
  });

  it('说明型技能（llm_only）：正文就是给模型的指令——改了正文算模型看得到', () => {
    mkdirSync(join(skillsDir, 'demo-writer'), { recursive: true });
    const text = '---\nname: demo-writer\nversion: "1.0.0"\ndescription: "Writes"\nexecution_mode: llm_only\n---\n\n# demo-writer\n\n第一步。\n';
    writeFileSync(join(skillsDir, 'demo-writer', 'SKILL.md'), text, 'utf-8');
    const r = explainSkillChange({ kind: 'skill_revision', skillName: 'demo-writer', content: text.replace('第一步。', '改成第二步。') }, skillsDir) as any;
    expect(r.explanation.modelVisible).toBe(true);
    expect(noticeCodes(r)).toContain('BODY_IS_THE_INSTRUCTION');
  });

  it('安全声明变了（去掉"带回外部内容"）：算模型看得到，并标成风险——采纳时本来就会被拦', () => {
    const r = explain(CURRENT.replace('brings_external_content: true\n', ''));
    expect(r.explanation.parts.effects).toBe(true);
    expect(r.explanation.modelVisible).toBe(true);
    const removed = r.explanation.notices.find((n: any) => n.code === 'EFFECT_REMOVED');
    expect(removed).toMatchObject({ level: 'warn', params: { effect: 'brings_external_content' } });
  });
});

describe('清单与脚本对不对得上', () => {
  it('参数表新增了参数被点名；清单里写了、脚本里没读的参数标成风险（带参数名与脚本名）', () => {
    const draft = withField(CURRENT, 'input_schema', ...URL_AND_MAX, '    timeout_ms:', '      type: integer');
    const r = explain(draft);
    expect(r.explanation.parts.inputSchema).toBe(true);
    expect(r.explanation.notices).toContainEqual({ code: 'PARAM_ADDED', level: 'info', params: { param: 'timeout_ms' } });
    expect(r.explanation.notices).toContainEqual({ code: 'PARAM_NOT_READ_BY_SCRIPT', level: 'warn', params: { param: 'timeout_ms', script: 'scripts/main.mjs' } });
    // 脚本真的读了的那两个不点名（点号写法与解构写法都认）
    expect(r.explanation.notices.filter((n: any) => n.code === 'PARAM_NOT_READ_BY_SCRIPT')).toHaveLength(1);
  });

  it('参数表去掉了参数 → 点名', () => {
    const draft = withField(CURRENT, 'input_schema', 'input_schema:', '  type: object', '  properties:', '    url:', '      type: string');
    expect(explain(draft).explanation.notices).toContainEqual({ code: 'PARAM_REMOVED', level: 'info', params: { param: 'max_chars' } });
  });

  it('参数表只是键的顺序不同 → 不算变了，也不点名', () => {
    const draft = withField(CURRENT, 'input_schema', 'input_schema:', '  type: object', '  properties:', '    max_chars:', '      type: integer', '    url:', '      type: string');
    const r = explain(draft);
    expect(r.explanation.parts.inputSchema).toBe(false);
    expect(noticeCodes(r)).not.toContain('PARAM_ADDED');
    expect(noticeCodes(r)).not.toContain('PARAM_REMOVED');
  });

  it('Python 脚本的写法（input.get、input[...]）也认', () => {
    mkdirSync(join(skillsDir, 'demo-py', 'scripts'), { recursive: true });
    writeFileSync(join(skillsDir, 'demo-py', 'SKILL.md'), '---\nname: demo-py\nversion: "1.0.0"\ndescription: "Py"\nexecution_mode: script\nscript_entry: scripts/run.py\ninput_schema:\n  type: object\n  properties:\n    url:\n      type: string\n    limit:\n      type: integer\n---\n\n# demo-py\n', 'utf-8');
    writeFileSync(join(skillsDir, 'demo-py', 'scripts', 'run.py'), "u = input.get('url')\nl = input['limit']\n", 'utf-8');
    const r = explainSkillChange({ kind: 'skill_revision', skillName: 'demo-py', content: readFileSync(join(skillsDir, 'demo-py', 'SKILL.md'), 'utf-8') + '\n补充一句。' }, skillsDir) as any;
    expect(r.explanation.notices.filter((n: any) => n.code === 'PARAM_NOT_READ_BY_SCRIPT')).toEqual([]);
  });
});

describe('其余检查', () => {
  it('简介超过模型能看到的长度上限 → 风险，报出实际长度', () => {
    const long = 'x'.repeat(MAX_DESCRIPTION_CHARS + 5);
    const r = explain(withField(CURRENT, 'description', `description: "${long}"`));
    expect(r.explanation.notices).toContainEqual({ code: 'DESCRIPTION_TOO_LONG', level: 'warn', params: { length: String(MAX_DESCRIPTION_CHARS + 5), limit: String(MAX_DESCRIPTION_CHARS) } });
  });

  it('内容变了、版本号没变 → 提示（带当前版本号）', () => {
    const r = explain(withBody(CURRENT, '# demo\n\n改过的正文。'));
    expect(r.explanation.notices).toContainEqual({ code: 'VERSION_UNCHANGED', level: 'info', params: { version: '1.0.0' } });
    const bumped = explain(withField(withBody(CURRENT, '# demo\n\n改过的正文。'), 'version', 'version: "1.1.0"'));
    expect(noticeCodes(bumped)).not.toContain('VERSION_UNCHANGED');
    expect(bumped.explanation.parts.version).toBe(true);
  });

  it('回滚：报出现在已有几版留底', () => {
    expect(explain(withBody(CURRENT, '# demo\n\n改过的正文。')).explanation.rollback).toEqual({ historyVersions: 1 });
  });

  it('脚本入口指到技能目录外面 → 当作脚本缺失，不读外面的文件', () => {
    const r = explain(withField(CURRENT, 'script_entry', 'script_entry: ../../outside.mjs'));
    expect(noticeCodes(r)).toContain('SCRIPT_MISSING');
    expect(noticeCodes(r)).not.toContain('PARAM_NOT_READ_BY_SCRIPT');
  });
});

describe('新技能草案', () => {
  const draft = '---\nname: demo-new\nversion: "1.0.0"\ndescription: "A new skill"\nexecution_mode: script\nscript_entry: scripts/main.mjs\ninput_schema:\n  type: object\n  properties:\n    q:\n      type: string\n---\n\n# demo-new\n\n正文。\n';

  it('没有"现在"这一版；声明要跑脚本却没有脚本文件 → 风险；没有留底可回滚', () => {
    const r = explain(draft, 'skill_new', 'demo-new');
    expect(r.ok).toBe(true);
    expect(r.explanation).toMatchObject({ kind: 'skill_new', skillName: 'demo-new', modelVisible: true, before: null, rollback: { historyVersions: 0 } });
    expect(noticeCodes(r)).toEqual(expect.arrayContaining(['NEW_SKILL', 'MODEL_VISIBLE_CHANGED', 'SCRIPT_MISSING']));
    expect(noticeCodes(r)).not.toContain('VERSION_UNCHANGED');
    expect(r.explanation.after).toMatchObject({ version: '1.0.0', executionMode: 'script' });
  });
});

describe('草案本身有问题 / 只读', () => {
  it('草案不是有效的清单（缺必填字段）→ 标明无效，不崩', () => {
    const r = explain('---\nname: demo-reader\n---\n\n没有版本、简介、执行方式');
    expect(r.ok).toBe(true);
    expect(noticeCodes(r)).toEqual(['DRAFT_INVALID']);
  });

  it('技能名不合法 → 拒绝计算', () => {
    expect(explain(CURRENT, 'skill_revision', '../../etc')).toEqual({ ok: false, message: '技能名非法: ../../etc' });
  });

  it('只读：算完之后技能目录里的文件一个字都没变、也没有多出文件', () => {
    const before = { skill: sha(join(skillDir, 'SKILL.md')), script: sha(join(skillDir, 'scripts', 'main.mjs')), entries: readdirSync(skillDir).sort() };
    explain(withField(CURRENT, 'description', 'description: "changed"'));
    expect({ skill: sha(join(skillDir, 'SKILL.md')), script: sha(join(skillDir, 'scripts', 'main.mjs')), entries: readdirSync(skillDir).sort() }).toEqual(before);
    expect(existsSync(join(skillsDir, 'demo-new'))).toBe(false);
  });
});
