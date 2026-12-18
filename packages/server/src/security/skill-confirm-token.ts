import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * 内置技能"二次确认"用的一次性令牌（2026-12-18，堵洞的收尾）。
 *
 * 编辑 / 删除内置技能等于往运行时里写指令——改一句提示，以后每次用到这个技能都会照做。
 * 原先的确认只是在请求头里写上技能名：名字谁都能写，拦不住任何自己拼请求的调用方。
 * 现在由服务端签发一枚令牌：绑定"技能名 + 动作"、短时有效、用一次就作废；
 * 界面在用户点了确认之后现取一枚带上。取令牌的接口是写接口，运行时自己发的请求（带自我标记）取不到。
 */

export const SKILL_CONFIRM_TOKEN_HEADER = 'x-confirm-token';
export const SKILL_CONFIRM_TOKEN_TTL_MS = 5 * 60_000;
export type SkillConfirmAction = 'edit' | 'delete';

/** 进程内密钥：第一次签发时生成，重启即换（令牌本来就只活几分钟） */
let secret: Buffer | null = null;
/** 已用过的令牌编号 → 过期时间；过期的顺手清掉，表不会长大 */
const used = new Map<string, number>();

function key(): Buffer {
  if (!secret) secret = randomBytes(32);
  return secret;
}
const sign = (body: string): string => createHmac('sha256', key()).update(body).digest('base64url');

function prune(now: number): void {
  for (const [jti, exp] of used) if (exp < now) used.delete(jti);
}

export function issueSkillConfirmToken(
  name: string,
  action: SkillConfirmAction,
  now: number = Date.now(),
): { token: string; expiresInSeconds: number } {
  prune(now);
  const exp = now + SKILL_CONFIRM_TOKEN_TTL_MS;
  const body = Buffer.from(JSON.stringify({ n: name, a: action, e: exp, j: randomBytes(12).toString('hex') })).toString('base64url');
  return { token: `${body}.${sign(body)}`, expiresInSeconds: Math.round(SKILL_CONFIRM_TOKEN_TTL_MS / 1000) };
}

/**
 * 校验令牌。通过返回 null（并把令牌作废）；不通过返回原因。
 * "不是为这个技能 / 动作签发的"不化作废——令牌用在正地方仍然可以。
 */
export function verifySkillConfirmToken(
  token: string,
  name: string,
  action: SkillConfirmAction,
  now: number = Date.now(),
): string | null {
  const text = String(token ?? '');
  // 形态：两段 base64url，中间一个点。形态不对的先挡掉，再做签名比对
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(text)) return '格式不对';
  const dot = text.indexOf('.');
  const body = text.slice(0, dot);
  const given = Buffer.from(text.slice(dot + 1));
  const expected = Buffer.from(sign(body));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return '签名不对';
  let data: { n?: unknown; a?: unknown; e?: unknown; j?: unknown };
  try {
    data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return '格式不对';
  }
  prune(now);
  if (typeof data.e !== 'number' || data.e < now) return '已过期';
  if (data.n !== name) return '不是为这个技能签发的';
  if (data.a !== action) return `不是为"${action === 'edit' ? '编辑' : '删除'}"签发的`;
  if (typeof data.j !== 'string' || used.has(data.j)) return '已经用过';
  used.set(data.j, data.e as number);
  return null;
}
