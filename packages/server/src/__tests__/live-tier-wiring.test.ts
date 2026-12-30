import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A11 · live 档的装配检查（只证明装配，不证明行为）：文件放对位置、默认测试集不收它、CI 不跑它、
 * 每个 live 文件都带"凭据不全就整组跳过"的守卫。行为（真的打通端点）只有 `npm run test:live` 给了凭据才验证。
 */

const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO = resolve(SERVER, '..', '..');

describe('A11 · live 档装配（只证明装配）', () => {
  const liveDir = join(SERVER, 'src', 'live');
  const liveFiles = readdirSync(liveDir).filter(f => f.endsWith('.live.ts'));

  it('live 文件以 .live.ts 结尾：默认配置的 include 模式一个都匹配不上', () => {
    expect(liveFiles.length).toBeGreaterThan(0); // 前提：确实有 live 文件（不然下面是空转）
    const config = readFileSync(join(SERVER, 'vitest.config.ts'), 'utf8');
    const patterns = [...config.matchAll(/'([^']*\*[^']*\.test\.[a-z]+)'/g)].map(m => m[1]);
    expect(patterns).toContain('src/**/*.test.ts');
    for (const file of liveFiles) {
      expect(file.endsWith('.test.ts'), file).toBe(false);
      for (const p of patterns) expect(p.endsWith('.live.ts'), `${p} 不该收 live 文件`).toBe(false);
    }
    // live 配置只收 live 文件
    const liveConfig = readFileSync(join(SERVER, 'vitest.live.config.ts'), 'utf8');
    expect(liveConfig).toContain("include: ['src/live/**/*.live.ts']");
    expect(liveConfig).not.toContain('setupFiles'); // 不挂统一前置（它会把域名解析换成桩）
  });

  it('每个 live 文件都带"凭据不全就整组跳过"的守卫；CI 不跑 live 档', () => {
    for (const file of liveFiles) {
      expect(readFileSync(join(liveDir, file), 'utf8'), file).toMatch(/describe\.skipIf\(!ready\)/);
    }
    expect(readFileSync(join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8')).not.toContain('test:live');
    const pkg = JSON.parse(readFileSync(join(SERVER, 'package.json'), 'utf8'));
    expect(pkg.scripts['test:live']).toBe('vitest run -c vitest.live.config.ts');
  });
});
