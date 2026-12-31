import { describe, expect, it } from 'vitest';

const files = await import('../answer-file.js').catch(() => null);

describe('交付文件识别', () => {
  it('按用户指定的输出类型和文件名识别，排除输入文件、解释、禁止生成和二进制格式', () => {
    expect(files).not.toBeNull();
    expect(files!.requestedFile('把 report.csv 转为 HTML 网页')).toBe('index.html');
    expect(files!.requestedFile('Create a JSON file named "metadata.json"')).toBe('metadata.json');
    expect(files!.requestedFile('帮我生成一个 HTML 文件给我下载')).toBe('index.html');
    expect(files!.requestedFile('帮我生成一个简单的html小游戏')).toBe('index.html');
    expect(files!.requestedFile('把这些数据做成 CSV，给我可下载的文件')).toBe('data.csv');
    expect(files!.requestedFile('生成周报.md')).toBe('周报.md');
    expect(files!.requestedFile('请写一个 SVG 图标')).toBe('image.svg');
    for (const text of ['解释这段 HTML', '不要生成网页，给一个说明', '帮我生成一个简短的 HTML 示例', '读取 report.csv 分析利润', '生成 月报.xlsx', '帮我写一句解释页面的话']) {
      expect(files!.requestedFile(text)).toBeUndefined();
    }
  });
  it('按输出要求识别文件，询问写法和回顾已生成的文件不触发新交付', () => {
    expect(files!.requestedFile('我需要一个 html 格式的邀请函')).toBe('index.html');
    expect(files!.requestedFile('请用 HTML 格式给我，保存为「私享会.html」')).toBe('私享会.html');
    expect(files!.requestedFile('我想要一份可下载的 Markdown 文件')).toBe('document.md');
    expect(files!.requestedFile('I need an HTML file for the event')).toBe('index.html');
    for (const q of ['写一个教程，解释 HTML 是什么', '看看刚生成的网页', '我需要了解 HTML', '我想要理解 JSON 的用途', '把现有的网页生成过程讲清楚', '给我解释一下 HTML 的写法', '说说如何生成 HTML 文件']) {
      expect(files!.requestedFile(q), q).toBeUndefined();
    }
  });

  it('生成文件与分析现有材料分开，保留明确指定且含空格的文件名', () => {
    for (const goal of ['给我分析一下 records.csv', '帮我对比一下网页的改动', '给我看看这个 HTML 文件',
      '请写一条 SQL 查询', '请用 Python 写个函数', '帮我写一段 Python 正则表达式',
      '如何做一个 HTML 页面？', 'How do I create an HTML file?', '帮我做一个网页的使用教程']) {
      expect(files!.requestedFile(goal), goal).toBeUndefined();
    }
    expect(files!.requestedFile('用示例数据生成 HTML 文件，不要写说明')).toBe('index.html');
    expect(files!.requestedFile('请生成一份 HTML 报告，来源为 records.csv')).toBe('index.html');
    expect(files!.requestedFile('请生成我可以下载的「季度 分析.html」')).toBe('季度 分析.html');
    expect(files!.requestedFile('Create an HTML report named "Quarter 1.html"')).toBe('Quarter 1.html');
    expect(files!.requestedFile('把记录保存为「查询.sql」')).toBe('查询.sql');
    expect(files!.requestedFile('给我生成一个 Python 脚本文件')).toBe('script.py');
  });

  it('只使用一个完整且格式匹配的交付片段，保留缩进和换行', () => {
    const extract = (name: string, text: string) => {
      const r = files!.answerRange(name, text);
      return r && text.slice(r.start, r.end);
    };
    expect(files).not.toBeNull();
    expect(extract('data.csv', '```csv\n列,值\n茶,1\n```')).toBe('列,值\n茶,1');
    expect(extract('a.py', '```python\nif True:\n  pass\n```')).toBe('if True:\n  pass');
    expect(extract('a.md', '````markdown\n# 文档\n```js\nx()\n```\n````')).toBe('# 文档\n```js\nx()\n```');
    expect(extract('a.json', ' {"n": 2} ')).toBe('{"n": 2}');
    expect(extract('a.json', '```json\n{bad}\n```')).toBeUndefined();
    expect(extract('a.svg', '<svg><path /></svg>')).toBe('<svg><path /></svg>');
    expect(extract('a.html', '<html><body>web</body></html>')).toBe('<html><body>web</body></html>');
    for (const text of ['```html\n<html>\n```', '已完成网页。', '```html\n<html>1</html>\n```\n```html\n<html>2</html>\n```', '```css\nbody {}\n```']) {
      expect(extract('a.html', text)).toBeUndefined();
    }
  });
});
