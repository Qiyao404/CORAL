# 证据工件

每个版本一个目录（还没定版本号的时候叫 `unreleased/`，发布时改成版本号）。只收文本和关键截图——每个数字都能指到这里的一个文件。

## 一个缺陷 / 一次测量写五段

| 段 | 写什么 |
|---|---|
| 环境 | 系统、Node 版本、基于的提交；数据是真实的还是造的 |
| 证实了什么 | 一两句话的结论 + 关键数字 |
| 复现 | 一条能照着敲的命令，或者步骤 |
| 契约 | 这件事应该是什么样（修好之后拿什么判定） |
| 缺口 | 没量的、没覆盖的、推断的部分 |

## 这一版目录里有什么

| 文件 | 是什么 |
|---|---|
| `measure-process-tree.md` | 测量：Windows 上结束进程树的漏杀率（只量了，没修） |
| `measure-evidence-store.md` | 测量：大结果被裁剪 / 存证据库的触发率（真实库只读） |
| `measure-test-antipatterns.md` | 只读体检：测试反模式扫描的结果与逐类结论 |
| `mutation-report.md` | 变异验证报告（`npx tsx scripts/mutate.mts --save` 生成，逐条结论与还原核对） |
| `mutation-report-typewriter.md` | 逐字渐显不积压（REG-83）那 6 条的变异报告 |
| `measure-typewriter.md` | 测量：逐字渐显的积压（真实页面，改前改后各一遍；用户报告的"回答被截断"与"字太慢"） |
| `mutation-report-rerun.md`、`mutation-report-rerun-2.md` | 分诊之后重跑的 27 条（动过的条目里另存下来的两部分） |
| `screenshots/` | 真实页面截图（`node scripts/screenshots.mjs` 截，演示模式的临时实例，不含任何私人数据；另有两张逐字渐显改前改后的对照） |
| `batch3/` | 第三批（第三段，2026-12-30）的证据：真实页面截图（标准 5 页 + 场景截图，中英各一）、压缩评测台的结果、回答模式在真实模型上的对照、变异验证的全量报告与一次补强后的重跑；见 `batch3/README.md` |
| `batch4/` | 第四段（2027-01-01 并入）的证据：新界面的标准截图（6 页，中英各一）与截图脚本的三处修正；见 `batch4/README.md` |

## 变异验证：初跑之后的分诊

初跑（`mutation-report.md`）：201 条，杀死 189 / 存活 10 / 无效 2，201 个文件还原核对一致。存活与无效逐条看过，分五类：

| 类别 | 条数 | 条目 | 处理 |
|---|---|---|---|
| 等价变异（改了实现、行为不变） | 2 | `web-undelivered-needs-trigger`（那个旗子是多余的：列表只在"没送达"事件里才放进东西）、`sess-group-order-scrambled`（映射的插入顺序就是声明的顺序） | 从清单删掉；顺手去掉那行多余的旗子 |
| "必须红"点名过多（点名里有一条按构造不可能红；同条目里别的用例确实红了） | 4 | `datadir-exists-always`、`evo-adoption-not-written`、`mem-superseded-block-unbounded`、`mem-keep-always-block` | 去掉点错的那个名字 |
| 点名指错了用例 | 1 | `trigger-skip-logged-as-started`（状态断言在另一条用例里） | 改成那条用例 |
| 替换文本本身是语法错误（杀死不算数） | 2 | `mem-superseded-flag-dropped`、`web-evidence-no-truncate-note` | 改对替换文本 |
| 真正的测试缺口 | 3 | `triggers-exec-not-newest-first`（不排序顺序也碰巧对）、`web-evidence-any-payload`（只看最终状态）、`web-evo-note-needs-event`（类型守卫被后面的载荷校验掩护） | 补强用例 |

之后新增 2 条（`mutate-relpath-absolute`、`web-pending-sync-throw`），各对应这一版后来修的一处问题。目标文件、条目或测试动过的 31 条全部重跑并变红：`mutation-report-rerun.md` 17 条、`mutation-report-rerun-2.md` 10 条，另外 4 条只在屏幕上跑过、没有另存。之后又新增 5 条（逐字渐显不积压，`mutation-report-typewriter.md`），清单现在是 207 条（另 1 条是 CI 上暴露的 shebang 问题，只在屏幕上跑过）。

**没有在分诊之后从头到尾再跑一遍。** 上表里的判断（尤其是"等价"两条）是人做的，没有第二种办法复核。

第三段定稿后从头到尾跑过一遍（清单 298 条，报告在 `batch3/mutation-report.md`）：前两段的 207 条里只有 `triggers-exec-not-newest-first` 存活——用例自己的时序漏洞（REG-90），补强后重跑变红（`batch3/mutation-report-rerun.md`）。

初跑报告抬头与第一行里的路径原本是本机绝对路径（脚本当时就这么打印），进公开目录之前改成了仓库相对路径，其余内容一字未动；脚本已改成一律输出仓库相对路径。
## 不收什么

带本机路径、密钥形态、个人内容的东西；原始数据库和它的备份；演示数据。入库前过一遍对账脚本（`npx tsx scripts/reconcile.mts`）。
