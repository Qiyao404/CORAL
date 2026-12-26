import type { FastifyInstance } from 'fastify';
import type { EvolutionService } from '../services/evolution-service.js';
import { platformConfig } from '../services/config.js';
import { explainSkillChange } from '../services/skill-change-explainer.js';

/**
 * 演化提议 API（自进化闭环的人审面）：
 *  · GET   /api/evolution/proposals?status=pending         提议列表（技能修订/新技能/画像）
 *  · GET   /api/evolution/proposals/:id/explain            技能类提议的改动说明（采纳前给用户看的事实，只读）
 *  · POST  /api/evolution/proposals/:id/decide             裁决 { accept: boolean, reason?: string }
 *     — 技能类接受即写盘热加载（旧版备份 .history/，采纳理由随这一版存进技能目录）；画像类接受即并入画像
 *     — reason 可留空；填了记在提议上，技能类采纳时随技能版本一起存（版本历史接口里看得到）
 */
export function registerEvolutionRoutes(app: FastifyInstance, evolution: EvolutionService): void {
  app.get('/api/evolution/proposals', async (request) => {
    const { status } = (request.query ?? {}) as { status?: string };
    const valid = status === 'pending' || status === 'accepted' || status === 'rejected' ? status : undefined;
    const items = evolution.list(valid);
    return { items, pending: evolution.list('pending').length };
  });

  // 采纳之前给用户看的"改动说明"：平台算出来的事实——模型看得到的部分变了没有、清单与脚本对不对得上、采纳后怎么回滚。
  // 只读：不落盘、不调模型；"为什么改"是提议自带的理由（模型写的，界面上标明未经核实）
  app.get('/api/evolution/proposals/:id/explain', async (request, reply) => {
    const { id } = request.params as any;
    const proposal = evolution.list().find(p => p.id === String(id));
    if (!proposal) return reply.status(404).send({ error: '提议不存在' });
    if (proposal.kind !== 'skill_revision' && proposal.kind !== 'skill_new') {
      return reply.status(400).send({ error: '只有技能修订和新技能草案有改动说明' });
    }
    const r = explainSkillChange(proposal, platformConfig.skillsDir);
    if (!r.ok) return reply.status(400).send({ error: r.message });
    return { explanation: r.explanation };
  });

  app.post('/api/evolution/proposals/:id/decide', async (request, reply) => {
    const { id } = request.params as any;
    const body = (request.body || {}) as { accept?: boolean; allowEffectDrop?: boolean; reason?: unknown };
    if (typeof body.accept !== 'boolean') {
      return reply.status(400).send({ error: '需要 accept（boolean）' });
    }
    // 裁决理由（可留空）：记在提议上；技能类采纳时随这一版技能一起存。只收字符串——对象 / 数字不当作理由
    if (body.reason !== undefined && typeof body.reason !== 'string') {
      return reply.status(400).send({ error: 'reason 需要是字符串' });
    }
    // 修订稿把现有技能的效果声明弄丢的，采纳时会被拒；确实要去掉声明要明确写 allowEffectDrop: true
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const r = await evolution.decide(String(id), body.accept, {
      allowEffectDrop: body.allowEffectDrop === true,
      // 没填就不带这个键：服务收到的参数形状与从前一致
      ...(reason ? { reason } : {}),
    });
    if (!r.ok) return reply.status(400).send({ error: r.message });
    return r;
  });
}
