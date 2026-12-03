# GAIA × CORAL 评测报告

> 生成于 2026-12-03T07:29:48.646Z · 官方 GAIA benchmark validation split（gaia-benchmark/GAIA）
> 任务范围：text-only 题（无附件）· 结果文件快照 85 题
> 运行配置：结果文件未记录运行配置；按版本历史推断：v2.4.0 发布（2026-11-06）之后、v2.5.0 发布（2026-11-19）之前的工作区。评测脚本固定设置：预算无上限（maxSteps=0 / maxTokens=0）、工作区 auto 无人值守、单题限时 25 分钟（脚本默认值）
> 评分：官方 normalization（lowercase/去冠词/去标点/空白归一/数值等价）后 exact match — 确定性评分，无 judge 模型
> 结果来源：data/gaia-results.backup-v25.json（不随仓库发布）

## 总分（accuracy）：**87.1%**（85 题，答对 74 题）

口径：以全部抽样题为分母，未正常完成（超时 / 出错）计为未答对。本次 85 题中正常完成 82 题、未完成 3 题（completed 82、timeout 3）。仅按正常完成的题计为 74/82 = 90.2%。

### 分层
- Level 1：37/41（90.2%）
- Level 2：25/26（96.2%）
- Level 3：12/18（66.7%）

### 逐题记录
逐题记录未随本报告发布。

### 复现
跑评测：`HF_TOKEN=<token> npx tsx scripts/gaia-eval.mts --n 30`（断点续跑：data/gaia-results.json）
只重新生成报告、不跑评测：`npx tsx scripts/gaia-eval.mts --report-only <结果文件> [--with-details] [--run-config "<运行配置说明>"]`
