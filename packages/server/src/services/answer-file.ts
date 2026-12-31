/** 只在明确索要文本文件时启用。用户输入和模型正文都不能用作磁盘路径。 */
const aliases: Record<string, string> = { 网页: 'html', htm: 'html', html5: 'html', markdown: 'md', javascript: 'js', typescript: 'ts', python: 'py', yml: 'yaml', text: 'txt', plaintext: 'txt' };
const names: Record<string, string> = { html: 'index', svg: 'image', csv: 'data', json: 'data', md: 'document', txt: 'document', css: 'style', js: 'script', ts: 'script', py: 'script', xml: 'data', yaml: 'config', sql: 'query' };
const extOf = (tag: string) => aliases[tag] ?? tag;
export const fileFormat = (name: string) => extOf(name.split('.').pop()!.toLowerCase());

export function requestedFile(goal: string): string | undefined {
  if (/(?:不要|无需|不用|禁止|不必|别|如何|怎么|怎样|do not|don't|how (?:do i|to))\s*(?:生成|创建|写(?!说明|解释)|导出|制作|给我|做|create|write|generate|make)|示例(?!数据|素材)|代码片段|example|snippet/i.test(goal)) return;
  const format = /网页|\b(?:html5?|htm|svg|csv|json|md|markdown|txt|css|js|javascript|ts|typescript|py|python|xml|ya?ml|sql)\b/i;
  const target = goal.split(/生成(?!的)|新建|创建|写出?|导出|制作|做|给我|输出|保存为?|转[为成]|交付|下载|(?:需要|想要)(?=一[份个张页]|可下载)|\b(?:make|build|export|generate|create|write|save|produce|as|need an?)\b/i);
  if (target.length < 2) return;
  const text = target.slice(1).reverse().find(part => format.test(part));
  if (!text || /^\s*(?:分析|对比|检查|读取|看看|查看|核对|总结|评估)/.test(text)
    || /解释|讲解|教程|写法|了解|什么意思|怎么用|explain|tutorial/i.test(text)) return;
  const ext = extOf(text.match(format)![0].toLowerCase());
  const named = text.match(/[「《"'“\x60]([_\p{L}\d-][\w\p{L}. -]{0,95}\.[a-z]{2,10})[」》"'”\x60]/iu)?.[1]
    ?? text.match(/(?:^|[\s/\\：:,，=]|(?:文件名|命名|取名)为?)((?!\.)[\w\p{L}.-]{1,96}\.[a-z]{2,10})(?![a-z\d])/iu)?.[1];
  if (named && fileFormat(named) === ext) return named;
  // 写查询或函数通常只需要回答。明确索要脚本或文件时再提示模型落盘。
  if (/^(?:py|ts|js|sql|css)$/.test(ext) && !/脚本|文件|下载|保存|script|file|download|save/i.test(goal)) return;
  return names[ext] + '.' + ext;
}

/** 只记录终稿内的区间，刷新后仍能按原字节下载，无需重复保存全文。 */
export function answerRange(name: string, answer: string): { start: number; end: number } | undefined {
  const ext = fileFormat(name);
  const blocks = [...answer.matchAll(/^ {0,3}(\x60{3,}|~{3,})[ \t]*([\w-]*)[ \t]*\r?\n([\s\S]*?)\r?\n {0,3}\1[ \t]*\r?$/gm)];
  if (blocks.length > 1) return;
  const match = blocks[0];
  if (match?.[2] && extOf(match[2].toLowerCase()) !== ext) return;
  const body = match ? match[3] : answer.trim();
  if (!body.trim()) return;
  if (ext === 'html') {
    if (!/^(?:<!doctype\s+html[^>]*>\s*)?<html\b[^>]*>[\s\S]*<\/html>$/i.test(body.trim())) return;
  } else if (ext === 'svg') {
    if (!/^(?:<\?xml[^>]*>\s*)?<svg\b[^>]*>[\s\S]*<\/svg>$/i.test(body.trim())) return;
  } else if (ext === 'json') {
    try { JSON.parse(body); } catch { return; }
  } else if (!match) return;
  const start = match ? match.index! + match[0].indexOf('\n') + 1 : answer.indexOf(body);
  return { start, end: start + body.length };
}
