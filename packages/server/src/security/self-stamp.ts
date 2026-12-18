import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/**
 * 运行时自我标记（2026-12-17）。
 *
 * 要解决的事：本机管理接口没有鉴权，只靠"只监听回环地址"保护；而模型自带的联网工具
 * （http_fetch）就是从本机发出请求的——网页里一段提示词注入，就能让模型去调这些接口。
 *
 * 做法：运行时自己发出的每一个请求都带一个进程内随机的标记头；服务端见到
 * "带标记的写请求"一律拒绝。两头都是确定性的代码：
 *  · 标记由工具代码注入，模型给的请求头覆盖不了它（甩不掉）；
 *  · 界面与本机其它程序不会带这个头，所以照常工作；
 *  · 只管写方法——读请求本就是接口公开给本机的东西，守卫不改变它们的可见性。
 *
 * 边界（如实）：
 *  · 它挡的是"模型经运行时的联网工具写自己的接口"，不是本机接口的访问控制——
 *    同用户的本机程序本来就能直接读写数据目录，给接口加令牌对它们没有意义；
 *  · 新增的写类接口自动受保护（守卫挂在应用层，不依赖逐条登记）；
 *    以后若有新的"运行时自己发请求"的出口，必须走 fetchWithRecovery 或同样带上标记。
 */

export const SELF_STAMP_HEADER = 'x-coral-self';
export const SELF_REQUEST_BLOCKED_CODE = 'SELF_REQUEST_BLOCKED';

/** 写方法：会改变状态的请求。HEAD / GET / OPTIONS 不在其中。 */
const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

let stamp: string | null = null;

/** 进程内标记：第一次用到时生成，之后不变 */
export function selfStamp(): string {
  if (!stamp) stamp = randomBytes(24).toString('hex');
  return stamp;
}

/** 测试用：清掉缓存，下一次取到新的标记 */
export function resetSelfStampForTests(): void {
  stamp = null;
}

/** 把标记加到请求头上（放在调用方的请求头之后——同名头以这里的为准） */
export function withSelfStamp(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...headers };
  // 调用方（含模型）给了大小写不同的同名头时一并去掉，免得发出去两份
  for (const key of Object.keys(out)) {
    if (key !== SELF_STAMP_HEADER && key.toLowerCase() === SELF_STAMP_HEADER) delete out[key];
  }
  out[SELF_STAMP_HEADER] = selfStamp();
  return out;
}

export function isSelfStamped(headers: Record<string, string | string[] | undefined>): boolean {
  return headers[SELF_STAMP_HEADER] !== undefined;
}

/**
 * 服务端守卫：带标记的写请求 → 403。装在应用层（onRequest），对所有路由生效。
 * 返回 false / 回复请求即短路，处理函数不会被调用。
 */
export function installSelfRequestGuard(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    if (!WRITE_METHODS.has(request.method)) return;
    if (request.headers[SELF_STAMP_HEADER] === undefined) return;
    return reply.status(403).send({
      error: '运行时自己发出的请求不能修改本机管理接口（联网工具带自我标记的写请求一律拒绝）',
      code: SELF_REQUEST_BLOCKED_CODE,
    });
  });
}
