/**
 * 密钥形态（2026-12-25）
 *
 * 两个地方要用同一套判法：仓库公开内容体检（scripts/reconcile.mts）与技能导入拒收（skill-runtime/skill-importer.ts）。
 * 各写一份的话，迟早一处改了另一处没改——所以放在这里，两边都来拿。
 *
 * 两条规矩：
 *  · 只按"样子"判定（私钥块、带前缀的长随机串、带值的凭据赋值），不按"看起来像随机串"猜——提交号、普通标识符不受影响；
 *  · 结果只报"类别 + 行号"，绝不回显命中的内容：日志、接口返回、报错里都不能出现密钥本身。
 *
 * 测试文件里要有"长得像密钥的假值"才能测掩码与拦截——要不要豁免测试文件，由调用方按自己的场景决定
 * （公开体检与技能导入都豁免：真密钥不会因为待在测试里就不算密钥，所以测试里的假值要明显是假的）。
 */

export type SecretShapeRule = readonly [category: string, re: RegExp];

/** 形态类规则。顺序即优先级：先看更具体的 */
export const SECRET_SHAPE_RULES: ReadonlyArray<SecretShapeRule> = [
  ['私钥', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/],
  ['模型服务密钥', /\bsk-(?:ant-)?[A-Za-z0-9_-]{24,}/],
  ['代码托管平台令牌', /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}/],
  ['云访问密钥', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['数据集访问令牌', /\bhf_[A-Za-z0-9]{30,}\b/],
  ['带值的凭据赋值', /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*["'][A-Za-z0-9_\-./+=]{20,}["']/i],
];

export interface SecretHit {
  category: string;
  /** 行号，从 1 数 */
  line: number;
}

/** 一段文本里第一处密钥形态；没有 → null。逐行匹配（规则都不跨行） */
export function findSecretShape(text: string): SecretHit | null {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const [category, re] of SECRET_SHAPE_RULES) {
      if (re.test(lines[i])) return { category, line: i + 1 };
    }
  }
  return null;
}

/**
 * 一看就像密钥的文件名 → 类别；不像 → null。
 * 模板与样例（.env.example / .sample / .template）不算——它们的内容照样过 findSecretShape（示例里只该放占位符）。
 */
export function secretLikeFileName(name: string): string | null {
  const n = name.toLowerCase();
  if (/^\.env(?:\.(?!(?:example|sample|template)$).+)?$/.test(n)) return '环境变量文件';
  if (/\.(?:pem|key|p12|pfx|keystore)$/.test(n)) return '密钥 / 证书文件';
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(n)) return '私钥文件';
  if (n === '.netrc' || n === '_netrc') return '登录凭据文件';
  return null;
}

/** 测试文件（公开体检与技能导入都对它豁免"正文里的密钥形态"这一项） */
export const TEST_FILE = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[a-z]+$/;
