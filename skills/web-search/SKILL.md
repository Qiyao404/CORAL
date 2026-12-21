---
name: web-search
version: "1.2.0"
description: "联网搜索：返回标题/链接/摘要。三级后端链 — 已配置时用 Tavily/SearXNG（质量最好），未配置自动降级到免 key 通道（Bing RSS / DuckDuckGo Lite），永远可用。支持多查询批量检索与正文抓取，便于数值核验。"
domain: tools
capabilities: []
brings_external_content: true
input_schema:
  type: object
  properties:
    query: { type: string, description: "搜索词（单条）；与 queries 至少给一个。多个查询用 queries 批量提交" }
    queries: { type: array, items: { type: string }, description: "批量检索：一次提交 2-4 条查询，减少往返（推荐用于交叉验证）" }
    max: { type: number, description: "每条查询的结果条数 1-10（默认 5）" }
    fetch: { type: boolean, description: "是否抓取最靠前 3 条结果的正文（默认 false）；核验数字时设为 true。抓不到的那条会标「未取正文」" }
    site: { type: string, description: "限定站点，如 carnewschina.com / cleanTechnica.com" }
output_schema:
  type: object
  properties:
    results: { type: array }
    engine: { type: string }
execution_mode: script
script_entry: scripts/main.mjs
script_runtime: node
script_timeout_ms: 60000
status: stable
tags: [搜索, 联网]
source: builtin
x-planning:
  note: "需要用户配置才能用；引用本技能的 graph 应在 description 里提示先配置后端"
---

# web-search（可选技能）

**配置（二选一，写入项目根 `.env` 后重启）**：

```bash
# 方式一：Tavily（推荐 — tavily.com 免费注册，每月 1000 次额度）
CORAL_TAVILY_API_KEY=tvly-xxxxxxxx

# 方式二：自建 SearXNG（无限额，需要自己部署一个实例）
CORAL_SEARXNG_URL=http://127.0.0.1:8888
```

未配置时自动走免登录通道：360 搜索的网页版 → 必应 RSS → DuckDuckGo Lite。结果质量不如前两级，返回里带 `degraded` 提示；三家都失败才报错，不编造结果。对质量有要求就配上面两选一。
D21 决策：搜索不进内核 — 作为可选技能，用户自有 key、自带配额。

## 使用要点（重要）

本技能只负责**检索与抓取**，不负责核验结论。当任务要求「核实数字 / 排名 / 榜单」时，必须按下列流程操作，否则容易反复抓取、口径混淆、子任务失败：

1. **先定口径再检索**。明确指标定义（算的是哪个范围、按什么单位计），把口径写进查询词。例：查销量时先分清「纯电」与「含混动的新能源」、「车型」与「品牌」，查询词写成 `2024 global BEV-only model sales ranking exclude PHEV`。
2. **批量检索、一次到位**。用 `queries` 数组同时提交 2-4 条互补查询（如「榜单 + 官方年报 + 行业媒体」），避免串行反复调用。
3. **抓正文而非只看摘要**。核验数字时设 `fetch: true`（带回最靠前 3 条的正文开头，每条约 1500 字），或对关键页（例：carnewschina、CleanTechnica 这类行业媒体，或厂商年报）单独抓取正文；摘要里的数字常缺上下文。标了「未取正文」的页面，可用 web-reader 技能再抓一次。
4. **至少两个独立来源交叉**。同一数字需在两个来源一致才可采信；不一致时记录差异并说明取舍理由，不要强行凑一个结论。
5. **警惕口径污染**。同一个指标名在不同榜单里算法可能不同（含不含某个子类、按车型还是按品牌计），用之前先看清口径。例：新能源车榜单通常把混动算在内，不能直接当纯电销量用；同一车系里纯电与混动同名的，要先拆出纯电部分再参与纯电排名。
6. **保留出处**。输出结论时附来源链接与抓取时间，便于复核。

## 典型调用

```json
{ "queries": ["2024 global BEV model sales ranking", "Tesla Model Y 2024 global sales units", "BYD Seagull 2024 sales BEV"], "max": 5, "fetch": true }
```

## 边界

- 不保证结果时效；对强时效数据（销量、财报）应优先官方/行业媒体来源。
- 抓取失败或反爬时，降级为摘要模式并在输出中标注「未取正文」。
- `fetch` 只抓公网地址：结果里指向本机 / 内网的链接不抓，同样标注「未取正文」。
- 批量查询里某一条查不到时，结果照常返回，查不到的查询列在输出的 `empty` 里。
- 免登录通道抓的是公开的结果页：对方改版或拦截程序访问时，那一家解析不出结果，自动退到下一家。宽泛的查询（"某某 最新进展"）搜索引擎容易只按前半句理解，查询词写得具体一些更准。
- 若多源数字冲突无法调和，如实报告冲突，不臆造排名。