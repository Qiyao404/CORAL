# 第三批（2.8.7 的第三段）的证据

日期：2026-12-30。这一批在隔离副本里完成，并进 2.8.7；第一、二段的证据在上一级目录。

## 这一版目录里有什么

- `screenshots/`：真实页面的截图，都在 1440 宽。
  - 标准 5 页（对话页、控制台、技能页、设置页、连接器页），中英各一，来自演示模式的临时实例。
  - 场景截图，中英各一，来自"回环桩模型 + 真实构建的服务"的临时实例：
    `A0` 执行中的工具卡 · `A1` 任务执行中发补充时出现的三按钮选择条 · `A2` 点"打断并补充"之后 · `A2b` 对准"任务中途补充"的气泡 · `A3` 任务结束后气泡仍在 · `B1` 服务在工具调用中途被停掉、再起来之后，那张卡标成"结果未知" · `C0` 回答模式的下拉（默认详细）· `C1` 切到快速 · `C2` 快速任务的"快速回答"标记。
- `compress-bench.md`：压缩评测台（C6）——桩档与真实模型档的结果、对照实验、改了什么、还差什么。
- `quick-mode-real.md`：回答模式在真实模型上的对照（同一个问题：快速 64 秒 / 10 次工具调用，详细 556 秒 / 71 次）。
- `mutation-report.md`：全量变异验证的报告（清单 298 条，代码定稿后从头到尾跑的那一遍：杀死 297 / 存活 1 / 无效 0，298 个文件还原核对一致）。
- `mutation-report-rerun.md`：那一条存活补强用例之后的重跑（变红并还原）。

## 真实页面看出并当场改掉的两处

- 打断时把这一步里**已经有结果**的调用也删掉了。截图 `A2` 的第一版里，模型紧接着又原样派了一次子代理——它不知道刚才派过。改成只拿掉没有结果的调用，有结果的留在上下文里。
- 英文卡片上 `outcome unknown·verify before redoing` 的点号两侧没有空格，显得挤。

## 变异全量跑出来的一处时序漏洞

定稿后的全量跑杀死 297 / 存活 1。存活的是第二段的老条目 `triggers-exec-not-newest-first`（删掉"合并后的执行记录按时间排序"），点名的用例没有变红。

查明是用例自己的前提没有钉住：它打了两个触发器各一拍，指望"触发器列表是新建的在前"。列表按 `created_at` 倒序、没有第二排序键，两次新建落在同一毫秒时谁在前并不固定；顺序碰巧相同时，不排序的结果也是"新的在前"。单独重跑这条变异 6 次：1 次变红、5 次绿。

用例改成三拍交错发射（汇总 → 巡检 → 汇总）、发射时刻钉成固定值：不排序的话不管列表谁在前都会错。同样的重跑连做 8 次，8 次全部变红；另存一份就是 `mutation-report-rerun.md`。清单没动，实现没动。

## 怎么重新生成

```bash
npm run build
node scripts/smoke.mjs
node scripts/screenshots.mjs --out docs/evidence/2.8.7/batch3/screenshots
node scripts/screenshots-scenarios.mjs docs/evidence/2.8.7/batch3/screenshots zh
node scripts/screenshots-scenarios.mjs docs/evidence/2.8.7/batch3/screenshots en
npx tsx scripts/check-web-size.mts
npx tsx scripts/bench-compress.mts
npm run test:live                          # 要 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
npx tsx scripts/bench-compress.mts --live   # 同上；花的是维护者自己部署的模型
npx tsx scripts/mutate.mts --save docs/evidence/2.8.7/batch3/mutation-report.md
npx tsx scripts/mutate.mts --only triggers-exec-not-newest-first --save docs/evidence/2.8.7/batch3/mutation-report-rerun.md
```

## 不收什么

- 真实使用库的任何内容（任务目标、事件正文）。"先量再排"的两轮只读度量，输出只有编号与计数，原始数据来自真实使用库，留在维护者本机的私有记录里。
- 真实模型的端点地址、模型名、证书：证据里只写"自建端点"。真实模型上跑过的三样（live 档、压缩评测、回答模式对照）只收数字与结论。
