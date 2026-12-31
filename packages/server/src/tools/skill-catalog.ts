import { toolOk, type Tool } from './types.js';

// 高频基础能力与用户点选的技能始终可见。目录只决定发给模型的参数定义，
// 不影响调用、权限、工具别名、检查点或子代理可使用的完整集合。
const core = new Set(['skill_web-reader', 'skill_web-search', 'skill_code-exec']);
const words = new Intl.Segmenter('zh', { granularity: 'word' });

export function withSkillCatalog(tools: Tool[], goal?: string): Tool[] {
  const skills = tools.filter(t => t.source === 'skill');
  const text = goal?.toLowerCase();
  const shown = new Set(skills.filter(t => !text || core.has(t.name) || text.includes(t.name.slice(6).toLowerCase())).map(t => t.name));
  if (text) {
    const terms = new Set<string>();
    for (const { segment, isWordLike } of words.segment(text)) {
      if (isWordLike && segment.length > 1 && !/^(使用|技能|生成|一个|需要|帮我|文件|进行|请用|the|use|for|and|with|skill)$/.test(segment)) terms.add(segment);
    }
    const scores = skills.filter(t => !shown.has(t.name)).map(t => {
      const summary = t.name.slice(6) + ' ' + t.description.toLowerCase();
      let score = 0;
      for (const term of terms) if (summary.includes(term)) score += term.length;
      return { name: t.name, score };
    });
    for (const t of scores.filter(t => t.score > 0).sort((a, b) => b.score - a.score).slice(0, 4)) shown.add(t.name);
  }
  const names = skills.map(t => t.name.slice(6));
  const load: Tool = {
    name: 'load_skills', source: 'builtin', permission: 'auto',
    description: 'Load missing skill definitions for the next step. Pick names from the catalog, or ["*"] for all. This does not execute a skill.',
    inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string', enum: ['*', ...names] } } }, required: ['names'] },
    showDefinition: () => shown.size < skills.length,
    async invoke(input: any) {
      const requested = new Set<string>(Array.isArray(input?.names) ? input.names : []);
      const found = skills.filter(t => requested.has('*') || requested.has(t.name) || requested.has(t.name.slice(6)));
      for (const t of found) shown.add(t.name);
      return toolOk({ loaded: found.map(t => t.name), ...(!found.length ? { available: names } : {}) });
    },
  };
  return [...tools.map(t => t.source === 'skill' ? { ...t, showDefinition: () => shown.has(t.name) } : t), load];
}
