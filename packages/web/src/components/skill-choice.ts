export type SkillChoice = {
  name: string;
  description: string;
  source?: string;
  tags?: string[];
  domain?: string;
  status?: string;
};

export function skillLabel(t: (key: string) => string, name: string, kind: 'label' | 'domain' = 'label') {
  const key = 'skills.' + kind + '.' + name;
  const label = t(key);
  return label === key ? name : label;
}

export function skillSummary(t: (key: string) => string, skill: SkillChoice) {
  if (skill.source !== 'builtin') return skill.description;
  const key = 'skills.summary.' + skill.name;
  const summary = t(key);
  return summary === key ? skill.description : summary;
}

export function matchesSkill(skill: SkillChoice, query: string, t: (key: string) => string) {
  const q = query.trim().toLowerCase();
  return !q || [skill.name, skillLabel(t, skill.name), skillSummary(t, skill), skill.description, skill.domain,
    skill.domain && skillLabel(t, skill.domain, 'domain'), ...(skill.tags ?? [])]
    .some(field => field?.toLowerCase().includes(q));
}
