# 贡献指南

这个仓库是个人项目，维护者直接往 `main` 推送。这里写的是"提交之前要过一遍什么"和"加东西的路子"；与代码有关的工作规矩在 [AGENTS.md](./AGENTS.md)，每个版本验证了什么、没验证什么在 [docs/VERIFICATION.md](./docs/VERIFICATION.md)。

## 提交前自检清单

- [ ] **先红后绿**：新测试先让它红一次（去掉修复、改坏实现，或故意写错预期），再让它绿。
- [ ] **变异验证并核对还原**：把实现改坏一处，对应用例应当变红；做完确认文件全部还原。
- [ ] `npm test` 全绿（服务端 + 进度包 + 前端）；服务端、前端、SDK 三处 `tsc --noEmit`；`npm run build`。
- [ ] `npx tsx scripts/reconcile.mts`：版本号、内置工具清单、技能数、中英文档结构、公开内容全部对得上。
- [ ] `node scripts/smoke.mjs`：把真实构建出来的服务以演示模式起起来，走一遍首装路径。
- [ ] **中英文档同步**：`README.md` ↔ `README.en.md`、`DEMO.md` ↔ `DEMO.en.md`；界面文案中英两个字典一起改（有测试守着键对齐）。
- [ ] **新接口**：在 `packages/server/src/api/index.ts` 里注册，并到 `api/route-registry.ts` 登记为 read 或 write（不登记，测试会把你漏的那几行原样打出来）。
- [ ] **新的"会自己发请求"的地方**：登记进 `security/outbound-exits.ts`，带上自我标记（`security/self-stamp.ts`）并做目的地检查。
- [ ] **新的"能替换一份已有技能清单"的写入路径**：到 `security/__tests__/skill-manifest-writers.test.ts` 的登记表里登记，并保证它在覆盖前比对效果声明（`skill-runtime/skill-effects.ts`）——不登记，测试会把你漏的那几行原样打出来。清单里的 `accepts_code` / `sandboxed` / `brings_external_content` 决定审批与来源标记，修订时只许保留。
- [ ] **数据库变更**：追加一个新的迁移（不改已发布的版本），并在 `CHANGELOG.md` 的"升级须知"里写明。
- [ ] **界面改动**在真实页面上截图确认版式——组件测试只管结构，看不出挤压（`node scripts/screenshots.mjs` 一条命令截标准页面；改了导航或路由时顺手核对它的页面清单）。
- [ ] **公开仓库里只放该公开的**：不带密钥、个人内容、本机路径、私人项目的名字；配置示例里只放占位符；不出现外部同类产品的名字；只写"软件怎么用"，不写"作者拿它做什么"。提交前跑一遍 `npx tsx scripts/reconcile.mts`，它会扫将进入提交的文件。

## 怎么加一个内置工具

1. **声明**。在 `packages/server/src/tools/builtin/` 新建工具：`name`、`description`（模型选工具只看它）、`inputSchema`、`source`、`permission`，以及 `effects`（效果声明）。效果声明与审批档位冲突时取更严的一档，注册期强制——所以宁可如实声明，不要靠低调的 `permission` 蒙混。
2. **审批档位怎么推**。未声明效果 = 只读无副作用 = 自动执行；声明了写文件、执行进程、执行外部代码这类效果的工具，在工作区"每次问"的档位下走审批；工作区的"自动"档只提升写文件类工具。含义等同于"用户亲自签字"的工具（例如把一条记忆标成"用户已确认"）声明 `alwaysConfirm`——它每次都要本人批准，任何档位都不自动放行。
3. **会自己发请求的工具**。一律走 `tools/builtin/http.ts` 的统一出站函数（或同样带上自我标记并做目的地检查），并在 `security/outbound-exits.ts` 登记。
4. **证据层**。结果可能很大时设置 `maxResultSizeChars`：超限自动转存为证据记录，上下文只留摘要和续读位置。
5. **测试**。至少覆盖"效果声明与审批档位的推导"和一次真实调用；断言盯行为，每条用例带前提断言。改默认行为之前，先把同主题现有测试的标题读一遍——那里记着过去每个决定是为了防什么。
6. **文档**。内置工具清单在 README 中英两份里，由对账脚本守着：加完工具跑一遍 `npx tsx scripts/reconcile.mts`，按它的提示补齐。

## 提交说明与版本

- 提交说明只呈现最终状态，一句话说清改了什么；有对应的错题集编号时引用（`REG-xx`，见 [docs/REGRESSIONS.md](./docs/REGRESSIONS.md)）。
- 行为变了、数据要迁移、有新的配置项——在 `CHANGELOG.md` 里写一段"升级须知"。
- 版本号在根目录与各子包的 `package.json`、锁文件、README / DEMO 抬头、启动横幅里各有一份，对账脚本会逐项核对。
- 公开文档里的数字（测试数、技能数、工具数）要能由一条命令重新生成；测试数写运行器报告的数。
