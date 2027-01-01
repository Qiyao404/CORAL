# CORAL 使用说明

> 版本随仓库：本文档与仓库当前代码保持同步，版本号以根目录 `package.json` 为准。
> 目标读者：业务用户 / 平台运维 / 二次开发者
> 目的：30 分钟内完成本地启动并跑通 1 个端到端任务

---

## 1. 环境要求

| 依赖 | 版本要求 | 说明 |
|------|---------|------|
| **Node.js** | ≥ 20 | 后端 + 前端运行环境 |
| **Python** | Python 3 | `code-exec`（Python 沙箱）、Word 预览时提取文字，以及 `information-filter` / `official-doc-expander` / `official-document-generator` 这几个脚本类 Skill 需要；不装也能启动，只是用到它们时会提示不可用 |

> 内置技能不需要浏览器；示例包 `examples/policy-analysis/` 的抓取脚本用 Selenium，需要自备 Chrome。

> **代理友好**：本机已开启 HTTP 代理（Clash / Surge / VPN）也能正常使用。
> 平台 LLM 走代理，政府网页（`.gov.cn`）可由脚本按 `.env` 里的直连开关绕过代理（见 Q1），互不干扰。
> 联网工具 `http_fetch` 与自己发请求的技能脚本（网页阅读、网页摘要、论文速递、仓库报告）读同一份代理设置：`.env` 里的 `CORAL_HTTP_PROXY`（其次 `HTTPS_PROXY` / `HTTP_PROXY`）；本机 / 内网地址与 `NO_PROXY` 里列出的主机照常直连。技能脚本里的代理需要 Node 22 及以上，低版本上照常直连、并在失败说明里写明。联网搜索技能保持直连（实测走代理后结果更差）。

---

## 2. 一键启动（开发模式）

### Windows · PowerShell

```powershell
# 在仓库根目录执行
./scripts/dev.ps1
```

### macOS / Linux

```bash
chmod +x scripts/dev.sh
./scripts/dev.sh
```

启动成功后：

| 服务 | 地址 | 说明 |
|------|------|------|
| 后端 API | http://localhost:3001 | Fastify 服务 |
| 前端 UI | http://localhost:5173 | Vite Dev 服务（启动后浏览器自行访问） |
| 健康检查 | http://localhost:3001/api/health | 验活 |

---

## 3. 生产模式（构建并启动）

```powershell
# Windows
./scripts/start.ps1
```

```bash
# macOS / Linux
./scripts/start.sh
```

两个脚本都会先构建前后端再启动。也可以一条命令（推荐，构建产物一体化、自检后启动）：

```bash
npm install && npm run build && npm start   # coral CLI：自检（端口/数据库/模型配置）→ http://127.0.0.1:3001
```

构建产物：

- 后端 → `packages/server/dist/`
- 前端 → `packages/server/public/`（由后端在同一端口 3001 托管 Web UI）

---

## 4. 默认 LLM 配置

默认使用 **阿里云 DashScope Coding · kimi-k2.5**：

```env
LLM_BASE_URL=https://coding.dashscope.aliyuncs.com/v1
LLM_API_KEY=<你的 DashScope 密钥>
LLM_MODEL=kimi-k2.5
```

> 首次启动且还没有任何模型配置时，平台会按上面的地址与模型名创建一个配置档，密钥取环境变量 `LLM_API_KEY`。密钥也可以启动后在「设置 → 模型配置」里填写，不要把它写进任何会提交的文件。
> **演示模式**需要显式开启（启动参数 `--demo`，或 `.env` 里 `CORAL_DEMO_MODE=true`）：所有 LLM 调用返回带 `mock: true` 标记的模拟数据，无需 API Key 即可体验全链路；控制台与「设置」页都会明显标识。
> 如果你之前用的是旧版 SiliconFlow（`api.siliconflow.cn`）配置，启动时会自动迁移：旧配置保留不删除（置为未启用），新的 DashScope 配置追加并设为生效。

也可以在 UI 上调整：**「设置 → 模型配置」**。

同一个设置可能出现在好几处（`.env`、设置页、发起任务时的参数），谁说了算见 README 的「配置：哪份说了算」。

### 4.1 接入自建 / 私有部署的端点（可选）

在「设置 → 模型配置」里新建一个配置，除了名称 / 地址 / 模型 / 密钥，还有三项只在接入私有部署的 OpenAI 兼容端点时才用。它们按配置各自保存，公共云服务的配置不用管。

| 项 | 什么时候填 |
|---|---|
| 思考档位 | 端点支持按档位控制思考（请求体字段 `reasoning_effort`）时选；留空 = 不发送，用服务端默认 |
| 思考预算 | 档位不是"关闭思考"时才有意义；留空 = 不单独限制。思考与回答共用单次输出的上限，预算填得太大，留给回答的空间就小 |
| 端点的 CA 证书 | 端点用自签证书时，把它的证书（PEM 文本）贴进来。只额外信任这一张，主机名校验照常进行；不要贴私钥，也不要用"跳过校验"的办法 |

- 保存即校验：证书不是合法的 PEM 会直接报错，原配置不动。
- 这两项请求字段是通用的：端点认不认由它自己决定。端点报 400 时，先把档位改回"不发送"试一次。
- 密钥照旧只填在「API Key」一栏；证书一栏和请求字段不要放任何密钥。

### 4.2 单价（估算任务费用用，可选）

模型配置里可以填单价，单位是**美元 / 百万 token**，分三项：输入、缓存命中、输出。缓存那一项留空 = 缓存命中的部分按输入价算。

- 填了之后，任务结束时按整个任务的用量算出一个**估算费用**，在对话页（用量旁边）和任务详情页都看得到；任务被取消也会算。
- 三项都留空 = 不估算，任务里写"未设单价"，不会显示成 0。
- 单价照服务商的价目表填。它是估算：阶梯价、缓存写入的价格、货币折算都没有算进去，和实际账单可能有出入。
- 改了单价只影响之后发起的任务：费用按开工时的单价算。

---

## 5. 第一个任务（5 分钟跑通）

### 5.1 简单任务（自然语言对话）

1. 浏览器访问 http://localhost:5173
2. 默认打开对话。点左侧「**新对话**」开始另一项工作。
3. 输入任务，例如：`帮我总结一段文本：人工智能（AI）是计算机科学的一个分支...`
4. 发送后可以看到当前进度。点「来源与过程」查看步骤，文件在答复下方预览和下载（见 9.10）。

### 5.2 斜杠命令一键起步

「对话」中输入：

```
/research 量子计算 最新进展
```

平台把命令模板展开成完整任务再执行（这里是深度调研：拆子问题、多源检索、交叉验证，产出带引用与置信分级的报告）。预置命令见 9.5。

---

## 6. 创建你自己的技能（无需写代码）

1. 点「更多工具 → 创建技能」，或在完成的答复下方点「存为技能」。后者只预填可编辑的做法，发送前不会创建空草稿。
2. 输入需求：「我要一个能根据关键词从小红书采集前 50 条笔记并导出 Excel 的技能」
3. AI 多轮反问：name? 输入参数? 执行模式? ...
4. 右侧实时显示 SKILL.md 草稿
5. 字段进度条全绿后点「预览」检查 → 「提交」
6. 技能列表立即出现新 Skill，可直接调用

执行模式选 `script` / `hybrid` 时默认生成 Node 脚本（入口 `scripts/main.mjs`）；在对话中明确要求 Python 才生成 `scripts/main.py`。脚本还没补齐时「提交」不可用；提交后端原子写盘并触发热重载，立即可用。

另一种方式是**安装现成的技能包**（npm / git / 本地目录三源）：

```bash
coral install npm:coral-skill-pack       # npm 技能包（--ignore-scripts 隔离安装）
coral install https://github.com/u/repo  # git 仓库（支持 tree 子路径）
coral install ./my-skill-dir             # 本地目录
coral install npm:coral-skill-pack --overwrite   # 同名覆盖（旧版备份进 skills/.history/）
```

多技能包约定把各技能放在包内 `skills/` 一级子目录，单技能包在包根放 `SKILL.md`；安装落盘即热加载，无需重启。

`--overwrite` 覆盖已有技能时，新版清单不许丢掉原技能的**效果声明**（`accepts_code` / `sandboxed` / `brings_external_content`），丢了的话这个技能导入失败，并说明丢的是哪一行；确实要去掉，加 `--allow-effect-drop`。

---

## 7. 编辑 / 删除技能

- 列表中每个卡片有 `测试 / 编辑 / 删除` 三个按钮
- **内置 Skill** 编辑或删除时弹窗要求输入完整名称二次确认；界面随后向服务端取一枚**一次性令牌**随请求带上。自己拼请求调这两个接口时同理：先 `POST /api/skills/:name/confirm-token`（body `{"action":"edit"}` 或 `{"action":"delete"}`），再把返回的 `token` 放进请求头 `x-confirm-token`，令牌绑定技能与动作、5 分钟有效、用一次就作废
- **效果声明只许保留**：清单里的 `accepts_code` / `sandboxed` / `brings_external_content` 决定模型代码要不要人工审批、外部内容带不带来源标记。保存时要是把原来有的某一行弄丢了，接口返回 400（错误码 `SKILL_EFFECTS_DROPPED`）并点名是哪一行，文件不会动，把那一行原样留在清单里再保存即可；确实要去掉，请求里带 `allowEffectDrop: true`
- **采纳修订提议、版本回滚同理**：采纳一份丢了声明的修订提议会被拒（提议留在待裁决里并说明原因，点「拒绝」归档）；回滚到没有声明的旧版本会被拒（接口回 400）。确实要做，请求里同样带 `allowEffectDrop: true`
- **采纳前先看改动说明**：技能页上每条技能提议先给一句结论：模型看得到的部分（简介、参数表、安全声明）变不变、几项要注意。点「看改动说明」是六点说明：① 改了什么（简介变了就新旧并排）② 为什么改（模型的说法，标明未经核实）③ 有什么影响 ④ 风险与检查结果（清单里写了脚本不读的参数、简介超过 1024 字会被截掉、安全声明被去掉、新技能声明要跑脚本却没有脚本）⑤ 怎么恢复（采纳时自动留底，技能页「历史」一键回滚）⑥ 要不要确认。采纳必须在说明里点「确认采纳」；拒绝一键、不改任何东西。说明没取到时不能采纳，可以重试。画像增补 / 记忆改写两类提议不在此范围内，仍是直接「接受」
- **版本历史**：卡片上的「历史」列出全部版本与当前内容的 diff，可一键回滚（回滚前当前版自动备份）
- 默认删除仅取消注册（保留物理文件），勾选「物理删除」会移到 `skills/.trash/`

---

## 8. 关键文件路径

```
CORAL/
  ├── .env                          # 平台配置（LLM、代理、数据库路径等）
  ├── data/
  │   ├── coral.db                  # SQLite 数据库（runs / events / checkpoints / llm_profiles / 审计事件等）
  │   ├── hooks.json                # 外部命令守卫声明
  │   ├── run-budget.json           # 运行预算等运行设置
  │   ├── company_profile.json      # 公司业务画像
  │   ├── skill_builder_sessions.json  # 技能创建会话
  │   ├── commands/                 # 斜杠命令（*.md）
  │   ├── agents/                   # 具名子代理（*.md）
  │   ├── memory/                   # 长期记忆（Markdown，可直接编辑）
  │   ├── sessions/                 # 会话上下文（文件摘要 / 决策 / 中断点记录）
  │   ├── evidence/                 # 证据记录（超大工具结果的不可变存档，按 run 分目录）
  │   └── habits/                   # 习惯学习（observations.jsonl + habits.json）
  ├── skills/                       # 所有技能
  │   ├── _lib/                     # 共用零件（coral_progress.py / coral-progress.mjs 进度协议、proxy-fetch.mjs 等）
  │   ├── information-filter/       # 多源信息筛选
  │   ├── web-search/ web-reader/   # 联网搜索 / 网页正文抽取
  │   ├── data-transform/ summarize-document/ …   # 其余内置技能见 README「技能生态」
  │   ├── .history/                 # 覆盖 / 手动编辑 / 回滚前的自动备份
  │   └── .trash/                   # 物理删除的技能（可手动恢复）
  ├── examples/
  │   └── policy-analysis/          # 政策采集示例技能包（policy-scraper / policy-to-post 等；需 Python + Chrome/Selenium）
  ├── packages/
  │   ├── server/                   # 后端 (Fastify + WebSocket + SSE)
  │   └── web/                      # 前端 (React + Vite + Tailwind)
  └── docs/
      ├── REQUIREMENTS.md
      ├── DESIGN.md
      ├── DECISIONS.md              # 为什么这样设计、代价是什么、什么情况下该重新想
      ├── TASKS.md
      └── AUTHORING_PROGRESS.md     # 给 Skill 作者的进度协议指南
```

> 早期版本 `data/` 下的 `tasks.json` / `plans.json` / `agents.json` / `audit_logs.json` / `llm_configs.json` 已由 SQLite（`data/coral.db`）替代，新部署不会再生成这些文件。

---

## 9. 运行时纪律与运维

### 9.1 健康自检：`coral doctor`

启动前或排障时跑一条命令，自动分诊常见故障（每项带修复建议）：

```powershell
node packages/server/bin/coral.mjs doctor
```

检查项：构建产物新鲜度（源码比 dist 新 = 你跑的还是旧代码）、端口占用（占用者是否 CORAL 实例）、数据目录可写、磁盘水位（50/30/15GB 三级）、数据库完整性、模型配置、技能损坏清单、MCP 连接态。

> 经验法则：改完代码务必 `npm run build` 后**先确认旧进程已退出再启动**，否则测的是旧版本。doctor 的 `[build]` 项会直接告诉你产物是否过期。

### 9.2 运行时纪律（自动生效，无需配置）

- **改已有文件前必须先读过它**：Agent 改或覆盖已有文件前必须先读过它（没读过直接拒绝，读过再改就放行）。
- **收尾检查**：复杂任务的最终回答里出现"测试先跳过 / 后续再修"这类说法，会被退回重写。
- **没做完就接着做**：最终回答列了"未完成事项"、而步数或 token 预算还剩 15% 以上 → 退回继续做（最多两次），只把真正受阻的留在清单里。如实汇报的要求不变；评测会话不豁免。目前没有设置页开关。
- **证据记录**：超大工具结果自动落盘（`data/evidence/<runId>/`），上下文只留摘要，`evidence_read` 工具可取回。
- **三层压缩 + 冷却阶梯**：上下文 60%/85%/100% 三档水位先收纳旧结果、再全量摘要；摘要连续失败按 60s→300s→900s 递进冷却，冷却期间由确定性摘要顶上。
- **工具权限的推导**：审批档位由工具的效果声明（写文件 / 起进程 / 联网）推导，声明只能更严不能更松。

### 9.3 习惯学习

Agent 的工具调用被自动观察（`data/habits/observations.jsonl`），攒够量自动蒸馏出协作习惯（`data/habits/habits.json`）。置信度 ≥0.7 的习惯自动注入系统提示；`GET /api/habits` 查看全部，`POST /api/habits/:id/promote` 把 ≥0.8 且跨 ≥2 会话的习惯一键晋升为技能。

### 9.4 外部命令守卫（hooks）— 把纪律层变成开放接口

`data/hooks.json` 声明外部命令守卫，在 8 个生命周期点被调用，可以**否决 / 改写 / 补充**（修改后自动热加载）：

```jsonc
{
  "hooks": {
    "pre_tool_use": [
      { "matcher": "fs_write|fs_edit", "command": "node D:/guards/protect-env.mjs", "timeout": 30 }
    ],
    "stop": [
      { "command": "node D:/guards/final-check.mjs" }
    ]
  }
}
```

- **事件**：`pre_tool_use`（可 deny/ask/改写入参）、`post_tool_use`（观察结果）、`stop`（可退回最终回答）、`user_prompt_submit`（可拦任务/注入上下文）、`session_start`（注入上下文）、`session_end`（观察）、`pre_compact`（可拦压缩）、`notification`（审批通知）
- **契约**：stdin 收 JSON（事件+上下文）；stdout 可解析 JSON 时取 `{decision, reason, updatedInput, additionalContext}`；退出码 2 = 拒绝（stderr 为原因）
- **安全方向**：pre_tool_use 的守卫自身故障/超时 = 拒绝执行（fail-closed）；观察类事件故障 = 放行
- `matcher` 是工具名正则，仅工具类事件生效

**可视化管理的另一条路**：「**更多工具 → 钩子**」页可以完全替代手编 JSON，按事件分组添加/编辑/删除守卫、填写工具名正则与超时、逐条启停（停用保留配置不触发）、**测试按钮**用样例载荷真实执行一条命令（返回裁决解析 + 原始 stdout/stderr），页面底部是最近 50 条命中裁决流（事件 / 工具 / 决策 / 耗时）。两种方式等价（同一份 `hooks.json`），改动均自动热加载。

**续写既有会话（触发器的高级用法）**：创建触发器时填可选的"续写会话 ID"（`sess_…`，对话页会话列表可见），触发不再每次开新对话，而是把任务作为新消息投递到该会话，从最近 checkpoint 续接上下文。适合周期任务形成连续记录：每日价格巡检（配 price-watch 技能）写进同一价格日志、每周复盘（weekly-review-planning）落在同一条周报线上。

**触发器的三条保护规则（默认开）**：

- **防重叠**：上一轮的 run 还没跑完（含等审批、等回答）时，到期的这一次不发射，记为"因重叠跳过"；webhook 此时回 409，错误码 `TRIGGER_OVERLAP_SKIPPED`（稍后再试即可）。需要叠着跑的用法目前没有开关。
- **逐次执行记录**：每个触发器保留最近 200 条（时间、对应的 run、发射 / 跳过 / 失败 / 超时、原因）。「连接器 → 触发器」卡片上点「最近执行」可查；接口 `GET /api/triggers/:id/executions?limit=20`。
- **单轮时限（可选）**：创建时填"单轮时限（分钟）"，或之后在卡片上改（接口 `PATCH /api/triggers/:id`，body `{"maxDurationMin": 30}`；`null` = 不限）。到了时限这一轮还没跑完，就按取消收尾：结束原因记为 `trigger_time_limit`，对话页会说明这不是你手动取消的。需要写权限的定时任务建议配上它。

### 9.5 斜杠命令（用户快捷指令）

`data/commands/*.md`（首启自动播种 `/research` `/plan` `/review` `/brief` 四条）。聊天输入 `/research 量子计算` 会把命令模板展开成完整任务再执行（事件流 `run.created` 带 `expandedFrom` 留痕）。模板支持 `$ARGUMENTS`（全部参数）与 `$1..$9`（按词取参）。`GET /api/commands` 列出全部命令。

### 9.6 具名子代理（data/agents/*.md）

首启播种 4 个预置专员：`research-analyst`（调研）、`detail-reviewer`（评审）、`data-wrangler`(数据整理)、`doc-writer`(成文)。Agent 会通过 `agent_spawn` 的 `agent` 参数按名委派，预设的描述与触发例示注入主提示（教主模型何时委派），正文只进子代理。自定义：在 `data/agents/` 放一个 frontmatter 为 `name/description/when_to_use/tools` 的 Markdown，正文即子代理系统提示。`GET /api/agents` 列出。

### 9.7 ESTOP 急停与审批记忆

- **`coral pause [原因]`** 拉闸：所有新任务（含触发器/cron）被拒，运行中的不受影响；**`coral resume`** 解除。doctor 会提示当前是否拉闸中。
- 在「设置 → 工作区」开启「自动允许工作区文件写入与编辑」，内置 `fs_write`、`fs_edit` 和 `docx_write` 可以在原本写入需确认的工作区内自动执行。该开关默认关闭，影响同一服务的所有访问者。原本只读的仍只读，明确要求人工确认的规则仍生效。关闭后恢复各工作区原有权限，已发出的确认请求仍需处理。
- 审批接口 `POST /api/runs/:id/approvals/:aid` 传 `{approved:true, scope:"session"}` 允许本对话内同工作区同工具后续自动执行。未指定对话的旧调用共用服务会话。无人值守任务不继承这项临时授权。自动放行记录在 `tool.approval_auto` 事件里。`DELETE /api/approvals/session-rules` 清空临时规则。
- **拒绝并说明**：拒绝时可以留一句说明（body `{approved:false, reason:"换个文件名，别覆盖原文件"}`）。说明会出现在模型看到的工具结果里：模型据此改做法，而不是硬失败或放弃。对话页、审批中心、Workflow 页的审批卡片上都有理由框；不填时文案与原来一样。

### 9.8 运维 API

```
GET  /api/system/gc                 # 配置自清理扫描（过期证据/孤儿会话/损坏技能/回收站膨胀）
POST /api/system/gc                 # 逐项确认清理（body: {"ids": [...]}，软删除+日志可撤销）
GET  /api/runs/:id/evidence         # 该 run 的证据记录清单
POST /api/runs/:id/self-eval        # 五轴自评（准确/完整/清晰/可执行/简洁，低分必须给证据）
GET  /api/habits                    # 习惯列表
POST /api/habits/distill            # 手动触发蒸馏
```

### 9.9 多代理团队协作（team_* 工具组）

模型可自主组建团队并行干活：无需配置，`team_*` 工具默认在工具集中：

- **`team_spawn`**：派出**后台具名 teammate**（小写名，2-24 位）。立即返回不阻塞：主代理继续干别的，结果稍后收割。teammate 与 `agent_spawn` 子代理共享全部安全约束（工具不超父集、预算减半、深度 ≤2、取消级联）。
- **`team_send`**：代理间直接消息（`to` 为 teammate 名或 `"main"`）。**步边界投递**：运行中的代理在下一轮请求前收到，不打断正在执行的步骤；发给已收工的队友会立即报错（而不是回"已入队"）；队友收工时还没读到的消息随它的最终回答带回并留事件。
- **`team_tasks`**：共享任务板。`blockedBy` 声明依赖（强制无环），`revision` 乐观锁防两个代理互相覆盖，任务在全部阻塞完成后才"就绪"。
- **`team_wait`**：等待指定 teammate（或 `["all"]`）完成并取回最终回答。

边界：成员 ≤16、任务 ≤256、单消息 ≤16KB；teammate 名字本 run 内永久占用（失败的也不复用）。全部协作动作落 `team.*` 事件（任务详情页可见），Time-Travel 可回放。

试试："用团队并行做三件事：查 A、查 B、交叉验证 A 和 B 的结论，最后汇总"，模型会开 2-3 个 teammate 并行跑，任务板上跟踪进度。

### 9.10 预览和下载文件

可以直接说「生成一个 HTML 邀请函，命名为 invitation.html」。文件会列在答复下方。点击文件名或「预览」打开右侧面板，点「下载」取得原文件。

- 工作区文件取自原工作区，内容以磁盘当前版本为准。切换工作区不会把下载目标换成另一份同名文件。
- 未绑定可写工作区时，明确要求生成的 HTML、CSV、Markdown 等单份文本文件，可以从完整答复中提取为附件。多个候选片段或不完整的网页不会自动拼接成文件。此类附件随对话保存，删除对话前请先下载。
- Markdown 可以排版阅读，HTML 显示源码。Word 文档预览提取出的文字，PDF 和图片由浏览器显示。较大的文件可能只预览开头，下载不截断。

接口 `GET /api/runs/:id/artifacts` 和 `GET /api/sessions/:id/artifacts` 返回交付记录。`action` 为 `download` 时使用 `GET /api/runs/:id/download`，其他文件按原工作区和相对路径下载。

**运行预算**（步数 / token 上限）在「设置 → 运行与联网」的"运行预算"卡片调整，对新任务即时生效，填 0 = 无上限。可以在三处设置：发起任务时的请求参数、设置页、`.env`：优先级与默认值（默认 200 步 / 1000 万 token）见 README 的「配置：哪份说了算」。

**模型限流时**（服务商回了 HTTP 429）：对话页会写明"服务端说约多久恢复"：服务端没说就写"没有说明"。重试是两层：模型 SDK 自己先重试 2 次（照服务端给的时间等），放弃了平台再按自己的节奏试；每一次都记在任务详情页的事件时间线里（`loop.rate_limited`），事后查"为什么卡住"不用翻服务端日志。重试都失败时，失败信息里也带着"约多久恢复"。

### 9.11 @ 引用与提示词优化

- **`@` 引用文件**：输入框打 `@` 弹出工作区文件选择器（递归含子目录，实时过滤），↑↓/Tab/Enter 选择。发送时引用文件自动注入为任务上下文（按任务需要优先读取这些文件；已核实内容未变时可复用分析），并以附件标记形式挂在消息上。
- **优化提示词** 在输入框的「模型与回答选项」里 — 模型先理解你的意图（交付物/范围/约束），再改写为更明确的提示词（目标、可判定标准、输出格式），弹层可对照原文、可手动微调，采用后替换输入框。

### 9.12 跟进与任务控制

- **跟进**按「等我处理」「进行中」「稍后继续」组织。点「查看修改」回到提出请求的对话，核对文件、变更及所在工作区。多处编辑可合并展示。审阅期间原文件有变动时，需要重新核对。
- **暂停 / 继续任务**：任务执行中点「暂停任务」停在当前步骤（已输出的部分保留）；任务结束后点「继续任务」从上次保存的进度接着做。
- **修改**：点「修改」改写要求，保存后原任务停止、有效进度带入新版本（原对话保留；已写入的文件和外部操作不撤销）。
- **阶段结果** 在执行中请求阶段汇报，助手汇报后自动继续，最终整合为一份答复。
- **补充消息** 可选「立即补充」让要求在下一步生效，或「完成后再发」在本轮结束后发出。
- **重复执行** 在完成的答复下方设置每日或每周任务。确认前检查要求及本地时间。服务在线时按服务器计划运行，每次使用新对话，不继承原工作区、附件或临时授权。可以在「跟进」中修改、停用、查看最近一次任务或删除计划。

### 9.13 联网搜索技能：批量查询 / 限定站点 / 抓正文

`web-search` 支持一次提交多条查询、限定站点、把最靠前几条结果的正文带回来：

```json
{ "queries": ["第一条查询", "第二条查询"], "max": 5, "site": "example.com", "fetch": true }
```

- `query` / `queries` 至少给一个；`queries` 一次最多 4 条。结果按查询顺序合并、重复网址只留一条，每条带着它来自哪个查询；查不到的查询列在输出的 `empty` 里
- `site`：只要这个站点的结果（写域名即可，查询词会自动拼上 `site:`，返回后再按站点筛一遍）
- `fetch: true`：带回最靠前 3 条的正文开头（每条约 1500 字）；抓不到的那条标「未取正文」并说明原因。指向本机 / 内网的链接不抓，PDF 按 pdf-reader 的做法下载后提取
- 需要整页正文时用 `web-reader`（它是 `http_fetch` 的备用手段：站点拒绝了默认客户端、或需要带格式的正文时才用）；搜索后端需要在 `.env` 里配置（`CORAL_TAVILY_API_KEY` 或 `CORAL_SEARXNG_URL`，见技能说明，未配置自动走免 key 通道）

---

### 9.14 界面上的几处小改进

- **最近对话** 在左侧列表中悬停可固定或收起会话。通过列表旁的筛选按钮调整闲置多久后收起。同一问题的多个版本放在一起。用搜索可找到更早的任务。
- **等你拍板**：「更多工具 → 工作台」顶部把等你审批、等你回答、等你裁决的提议和最近失败的触发器列在一处，点了进到对应的页面；左侧「跟进」的「等我处理」是同一批事项的另一个入口。没事的时候这块不显示。
- **审批卡上逐行留意见**：写改审批卡上的改动，每一行改动右侧可以留一句意见（每条 40 字以内、最多 6 行）；点"拒绝"时这些意见和说明合成一条反馈发给模型，写着行号。
- **查看全文**：工具结果太长时模型只拿到摘要、全文存在证据库里；在答复下方的「来源与过程」里展开那次调用，有"查看全文"，一次最多显示前 20 万字。
- **触发器续接到某条会话**：「更多工具 → 连接器」里新建触发器时"任务落在哪里"三选一（每次新对话 / 接着某条已有会话 / 自己起一条对话线）；续写同一会话的触发器，会话里还有任务在跑时会跳过这一次，执行记录里写着原因。
### 9.15 任务执行中的三种补充方式 · 中途换模型

任务还在跑的时候在输入框里发一段话，会出现选择条，三个选择：

- **立即补充**：等当前这一步做完，在下一次请求前送给模型。任务照常进行，适合"再补充一个条件"。
- **打断并补充**：作废正在进行的这一步（模型调用或工具调用都算），任务不结束，你补充的内容直接进入下一次请求。适合"方向错了 / 先别往下做"。被作废的工具调用如果已经发出去，会标成"结果未知"，它可能已经生效，界面上会写明能不能直接重做。
- **排队发送**：等这一轮结束后，作为下一轮自动发出。

补充发出去后，对话里会留一条"任务中途补充"的气泡，上面写着送达状态：等待送达 → 已送达当前任务；任务中断时没来得及送达的会标成"没来得及送达"，并出现在回答上方的提示里，可以一键放回输入框。

任务执行中，输入框下方的「模型与回答选项」里还有一个"任务中途换模型…"的下拉：选另一份模型配置，从下一步起这个任务的主循环改用它（已经派出去的子代理不受影响）。新模型会先收到一份带预算的交接说明（最近的用户要求、清单状态、最后一条发言）。

### 9.16 web 钩子的验签与回声抑制

创建或修改 web 钩子时可以带两个可选项：

- `secret`（8–128 字符）：设了之后，打到 `POST /api/hooks/:id` 的请求必须带请求头 `x-coral-signature: sha256=<HMAC-SHA256(密钥, 原始正文) 的十六进制>`，不带或不对返回 401。密钥只存在本机数据库里，接口响应只报"有没有"，不返回本体。
- `echoWindowSec`：回声抑制的窗口（秒）。开了之后，同一个钩子在窗口内送来与上一轮完全相同的内容，会被判为回声（多半是自己触发的动作绕了回来）：这次不触发、记一条跳过记录、回 409。默认不设 = 不抑制；0 也是不抑制。

### 9.17 回答模式：详细（默认）与快速

输入框下方的「模型与回答选项」（输入框左下角的滑块图标）里，"回答模式"可以选"详细回答 / 快速回答"，默认详细；切换只在本次页面有效（重开页面回到详细，免得忘了自己切过、之后的问题都被答得很短）。

- **详细回答**：现有标准：全面调查、基于真实检索，可以写文件、派子代理。适合需要深入了解的问题。
- **快速回答**：让模型直接凭已有知识给简明答案：不写文件、不派子代理；只在真不知道、或答案会过时（价格、版本、新闻）时才查；步数最多 6 步（和你设的预算取小），所以模型想一直查也做不长；也不提供"先汇报阶段性结论"。任务的标题行会标"快速回答"。

接口：`POST /api/runs` 带 `answerMode: 'quick'`（缺省或 `'detailed'` = 详细；别的值返回 400）；任务事件 `run.created` 里带 `answerMode: 'quick'`。

### 9.18 按需加载技能与 `/` 选技能

模型每次请求只带着一部分技能的参数定义：三个常用技能（网页阅读、联网搜索、跑代码）、你在问题里点名的技能、按问题匹配到的最多四个；其余技能要用时由模型调 `load_skills` 展开（也可以一次全展开）。这只影响"模型看得到哪些说明"，不影响调用、权限和工具名纠正。某个技能没被用上时，可能是它没在这一次的清单里，在问题里直接点名（输入 `/` 选技能）最稳。

启动快照事件（`run.startup_snapshot`）里的 `offeredSkills` 记着这次任务一开始给了模型哪些技能。

### 9.19 自己调接口发任务：带上防重复的编号

调 `POST /api/runs` 时在请求头带 `Idempotency-Key: <编号>`（字母、数字、`._:-`，1–128 位）。没收到响应时用同一个编号、同样的请求内容重试，会拿回原来那个任务的编号和当前状态（HTTP 200）；同一个编号配了不同的内容返回 409。想故意再跑一次，换一个新编号。不带编号的请求和以前一样；工作流（`mode: 'graph'`）同样支持。

## 10. 常见问题

### Q1：政府网页打不开（代理污染）？

**A**：`.env` 中默认开启了：

```env
POLICY_FORCE_DIRECT=true
POLICY_NO_PROXY_DOMAINS=gov.cn,foshan.gov.cn,gd.gov.cn
```

脚本类技能的沙箱环境会透传这两个变量，抓取脚本可据此对 `.gov.cn` 直连。如果你要禁用此行为，把 `POLICY_FORCE_DIRECT` 改 `false`。（政策采集 / 政策转推文已移到示例包 `examples/policy-analysis/`，不在内置技能里。）

### Q2：Mock（演示）模式是什么？

**A**：演示模式是**显式开启**的（启动参数 `--demo`，或 `.env` 里 `CORAL_DEMO_MODE=true`），开启后所有 LLM 调用返回带 `mock: true` 标记的模拟数据，无需 API Key 即可体验全链路。控制台与「设置」页都会明显标识演示模式。不开启时不会自动降级：API 不可用就按错误处理。

### Q3：进度事件不更新？

**A**：看左侧栏底部的连接状态：断开时显示「正在重新连接」，恢复后显示「实时更新已连接」。任务列表的实时更新走 WebSocket，断了会自动重连；打开某个任务时它自己的事件走 SSE，并且先回放已有事件（晚加入、断线都不丢）。一直连不上时检查后端是否运行。

### Q4：如何查看历史任务？

**A** 按 `Ctrl+K` 或 `⌘K` 查找记录，或打开「更多工具 → 任务中心」按状态筛选。点开任务即可查看对应的会话或工作流详情。

### Q5：如何切换浅色 / 深色主题？

**A** 在「设置 → 外观与语言」中选择「浅色」「深色」或「跟随系统」。

- 设置存于浏览器本地（`localStorage` 键名 `coral.theme`），不影响其他用户
- 选择「跟随系统」时会响应操作系统级的 `prefers-color-scheme` 变化

### Q6：技能创建只能生成 Markdown 吗？能不能自动生成脚本？

**A**：**支持**。执行模式为 `script`（或 `hybrid`）时，AI 会生成完整脚本，**默认是 Node 脚本（`scripts/main.mjs`）**；当你在对话中明确要求 Python 时才生成 `scripts/main.py`：

- 脚本会按 CORAL 协议从 stdin 读 JSON 输入、用 `emit_progress` / `emit_log` 推送实时进度、最终从 stdout 输出 JSON 结果
- 右侧「SKILL.md 实时草稿」面板下方有脚本折叠预览，能看到完整代码
- 如果 mode 是 `script/hybrid` 但脚本还没生成，**「提交」按钮会被禁用**，并提示「还差 X 项」直到 AI 把脚本补齐
- 提交时后端会原子写盘到 `skills/<name>/scripts/`，触发热重载，**立即可用**

如果你只想让 AI 写一段 prompt 让平台 LLM 自己处理（不需要脚本），让 AI 把 mode 保持为 `llm_only` 即可。

### Q7：API 文档？

**A**：服务启动后访问下列端点：

```
GET  /api/health                              # 健康检查
GET  /api/config                              # 平台配置（脱敏）
GET  /api/stats                               # 统计

POST /api/tasks                               # 创建任务
GET  /api/tasks                               # 任务列表
GET  /api/tasks/:taskId                       # 任务详情（含 plan、agents、events）
POST /api/tasks/:taskId/cancel                # 取消任务
GET  /api/tasks/:taskId/stream                # SSE 实时事件流

POST /api/chat                                # 自然语言聊天入口（与 /api/tasks 等价）

GET  /api/skills?source=builtin|user          # 技能列表
GET  /api/skills/:name?full=1                 # 技能详情（含 frontmatter）
POST /api/skills/:name/test                   # 测试执行
POST /api/skills/import                       # 技能包导入（source 支持 npm: 前缀，等价 coral install）
POST /api/skills/:name/confirm-token          # 内置技能编辑/删除的一次性令牌
PUT  /api/skills/:name                        # 编辑（内置技能需带 x-confirm-token 头，见 §7）
DELETE /api/skills/:name?physical=true        # 删除
GET  /api/skills/:name/artifacts?path=...     # 产物下载

POST /api/skill-builder/sessions              # 创建技能创建会话
GET  /api/skill-builder/sessions/:id          # 会话详情
POST /api/skill-builder/sessions/:id/messages # 发送消息
POST /api/skill-builder/sessions/:id/commit   # 落盘
DELETE /api/skill-builder/sessions/:id        # 取消

GET  /api/company-profile                     # 公司画像
PUT  /api/company-profile                     # 保存（version 自增）
POST /api/company-profile/reset               # 恢复默认

GET  /api/llm/configs                         # LLM 配置列表
POST /api/llm/configs                         # 新增/更新配置
POST /api/llm/configs/:id/activate            # 激活
DELETE /api/llm/configs/:id                   # 删除

GET  /api/events?taskId=...&type=...          # 事件历史
GET  /api/events/stream                       # 全局 SSE 事件流
GET  /ws/events                               # WebSocket（双工）
```

---

## 11. 升级与数据

- 版本间的行为变化、数据迁移与「升级须知」统一看 [`CHANGELOG.md`](./CHANGELOG.md)。
- 配置在 `.env` 与「设置」页；数据（数据库 / 记忆 / 会话 / 证据 / 技能）都在 `data/` 与 `skills/` 下，升级前建议把这两处备份一份。
- **降级要当心**：数据库被更新版本的程序升级之后，换回旧版本会被拒绝启动（`coral doctor` 会说明两边各是哪个版本）。确实要用旧版本打开，先备份，再设置 `CORAL_ALLOW_NEWER_DB=1`，旧版本不认识新字段，有悄悄写坏数据的可能。

- **记忆文件里的"已被取代"标记**：一条记忆被新的说法取代后，在旧的那一段上面加一行 `<!-- superseded: 被什么取代 -->`（到空行或下一个标题为止都算这一段）。检索时这一段降权但仍找得到；离线对账和改写时的丢内容保护不再把它当成现状；采纳一条记忆改写时，被改写稿整个去掉的旧说法会自动这样留下来。
- **运行中补充的话会落库**：任务执行中补充的话写进这条任务的事件（`CORAL_PERSIST_USER_INPUT=false` 可关）；任务中断或服务重启后，收下了却没送到的话会在对话页列出来，可以一键放回输入框。
- **从仓库外启动会被校验**：没有显式给 `DATABASE_PATH`、库文件又不存在时拒绝启动，启动日志里写着实际用到的数据目录（见 `CHANGELOG.md` 的升级须知）。
- **启动任务可以带防重复的编号**（`Idempotency-Key` 请求头）：数据库多了一张 `run_requests` 表，只存请求摘要（迁移 012，只建新表、不动旧数据）；不带编号的调用不受影响。
- **写文件要不要先问，多了一个全局开关**：「设置 → 工作区」里的「自动允许工作区文件写入与编辑」默认关；它对同一服务的所有访问者生效，打开前先确认工作区绑的是哪些文件夹。

---

## 12. 下一步

- 想了解平台架构？→ [`docs/DESIGN.md`](./docs/DESIGN.md)
- 想知道"为什么这样设计"？→ [`docs/DECISIONS.md`](./docs/DECISIONS.md)
- 想给社区贡献新 Skill？→ [`docs/AUTHORING_PROGRESS.md`](./docs/AUTHORING_PROGRESS.md)
- 想看完整需求列表？→ [`docs/REQUIREMENTS.md`](./docs/REQUIREMENTS.md)
- 想跟踪开发进度？→ [`docs/TASKS.md`](./docs/TASKS.md)

---

**祝你使用愉快！如有问题请提 Issue。**
