import { describe, it, expect } from 'vitest';
import { secretLikeFileName, findSecretShape, SECRET_SHAPE_RULES } from '../secret-shapes.js';

/**
 * 密钥形态（2026-12-25 抽成共用模块）：仓库公开内容体检（scripts/reconcile.mts）与技能导入拒收（skill-importer.ts）
 * 用的是同一套规则——两处各写一份，迟早有一处改了另一处没改。
 * 规矩：只报"类别 + 行号"，绝不回显命中的内容。
 */

// 假密钥在测试里拼出来，不把一串像密钥的字面量留在源码里
const FAKE_KEY = `sk-${'a1b2c3d4'.repeat(4)}`;

describe('secretLikeFileName：文件名一看就像密钥', () => {
  it('环境变量文件、密钥 / 证书文件、私钥文件、登录凭据文件 → 报类别', () => {
    expect(secretLikeFileName('.env')).toBe('环境变量文件');
    expect(secretLikeFileName('.env.local')).toBe('环境变量文件');
    expect(secretLikeFileName('.ENV')).toBe('环境变量文件');
    expect(secretLikeFileName('server.pem')).toBe('密钥 / 证书文件');
    expect(secretLikeFileName('private.key')).toBe('密钥 / 证书文件');
    expect(secretLikeFileName('cert.p12')).toBe('密钥 / 证书文件');
    expect(secretLikeFileName('id_ed25519')).toBe('私钥文件');
    expect(secretLikeFileName('.netrc')).toBe('登录凭据文件');
  });

  it('模板与样例（.env.example 这类）、公钥、普通文件 → 不报', () => {
    for (const ok of ['.env.example', '.env.sample', '.env.template', 'id_ed25519.pub', 'environment.md', 'keystroke.json', 'monkey.md', '.envrc']) {
      expect(secretLikeFileName(ok), ok).toBeNull();
    }
  });
});

describe('findSecretShape：正文里的密钥形态', () => {
  it('私钥块、模型服务密钥、代码托管平台令牌、云访问密钥、带值的凭据赋值 → 报类别与行号（从 1 数）', () => {
    expect(findSecretShape(`第一行\napiKey = "${FAKE_KEY}"\n`)).toEqual({ category: '模型服务密钥', line: 2 });
    expect(findSecretShape('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----')).toEqual({ category: '私钥', line: 1 });
    expect(findSecretShape(`token: "ghp_${'z'.repeat(36)}"`)).toEqual({ category: '代码托管平台令牌', line: 1 });
    expect(findSecretShape(`x\nAKIA${'A'.repeat(16)}\n`)).toEqual({ category: '云访问密钥', line: 2 });
    expect(findSecretShape(`password: "${'p'.repeat(22)}"\n`)).toEqual({ category: '带值的凭据赋值', line: 1 });
  });

  it('占位符、空值、短的随机串、提交号 → 不报', () => {
    expect(findSecretShape('LLM_API_KEY=sk-your-api-key-here')).toBeNull();
    expect(findSecretShape('api_key=\napi_key: ""\napiKey: <你的密钥>')).toBeNull();
    expect(findSecretShape('commit 7f0d10a2bb7532f936f1278310d01946856a568b')).toBeNull();
    expect(findSecretShape('sk-ant-')).toBeNull();
    expect(findSecretShape('')).toBeNull();
  });

  it('规则表：每条都是"类别 + 正则"，类别不重复', () => {
    const categories = SECRET_SHAPE_RULES.map(([c]) => c);
    expect(new Set(categories).size).toBe(categories.length);
    expect(categories.length).toBeGreaterThanOrEqual(6);
  });
});
