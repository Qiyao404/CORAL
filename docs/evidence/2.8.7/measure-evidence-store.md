# 测量：大结果被裁剪 / 存证据库的触发率

## 环境

Windows 11、Node v22.20.0。数据是**真实使用库**（只读打开，没有走会跑迁移的那条开库路径；没有读任何任务内容，只数事件条数与字数）：440 个任务，其中 358 个正常完成；工具调用 17,670 次。测量日期 2026-12-25。

## 证实了什么

| 事件 | 次数 | 落在多少个任务里 | 含义 |
|---|---|---|---|
| `tool.evidence_saved` | 1,725 | 225（占全部任务的 51%） | 工具结果超过上限：全文进了证据库，交给模型的是摘要 |
| `tool.results_shelved` | 27 | 11（2.5%） | 上下文用到六成：较早的工具结果被归档成存根 |
| `loop.context_compressed` | 0 | 0 | 没有一次走到模型摘要压缩 |
| `loop.compact_deterministic` | 0 | 0 | — |

存进证据库的总量约 4.13 亿字符；单条中位 8.2 万、九成分位 51.8 万、最大 431 万字符。按工具分：网页抓取 1,575 次（91%）、网页阅读技能 127 次，其余零星。

另外核对了代码：前端里没有任何地方把"证据编号"接到"取全文"的接口上——也就是全文存了，但界面上看不到。

## 复现

对真实库只读汇总（先原样看一条记录弄清字段：`tool.evidence_saved { runId, agentId, tool, callId, evidenceId, chars }`、`tool.results_shelved { runId, agentId, shelved, reclaimedChars }`），再按事件类型数条数、数去重后的任务数、把 `chars` 求和与取分位。脚本是 `packages/server` 之外的一次性脚本，等价于：

```sql
SELECT COUNT(*), COUNT(DISTINCT run_id) FROM events WHERE type = 'tool.evidence_saved';
SELECT payload_json FROM events WHERE type = 'tool.evidence_saved';   -- 取 chars 求和、取分位
```

## 契约

结果太大时，全文应该找得回来：存进证据库（已有）、交给模型摘要（已有）、界面上能按编号取回全文（这一版补上：操作时间线上的"查看全文"，最多显示前 20 万字）。

## 缺口

- 只量了触发率与字数，没量"用户实际点开全文看了多少次"——入口是这一版才加的。
- 被归档（`results_shelved`）的那些结果，界面上同样只有存根，没有"取回"入口；这次没做。
- 测量脚本没有进仓库；数字随库变化，要重新量得再跑一遍。
