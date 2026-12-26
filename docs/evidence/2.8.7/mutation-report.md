# 变异验证报告

- 生成时间：2026-12-25T14:39:39.242Z
- 基于的提交：2c3d186（工作区里可以带有未提交的改动）
- 清单：scripts/mutations.json

```
变异验证：201 条（清单：scripts/mutations.json）
· 基线（packages/server：src/__tests__/docs-reconcile.test.ts）…
  全绿，36 条
  ✓ reconcile-testcount-gate：红了 3 条，必须红的都在内
  ✓ reconcile-testcount-def：红了 4 条，必须红的都在内
  ✓ reconcile-testcount-en-web：红了 1 条，必须红的都在内
  ✓ reconcile-testcount-zh-web：红了 1 条，必须红的都在内
  ✓ reconcile-testcount-zh-web-short：红了 2 条，必须红的都在内
  ✓ reconcile-testcount-en-web-short：红了 2 条，必须红的都在内
  ✓ reconcile-budget-wan：红了 4 条，必须红的都在内
  ✓ reconcile-budget-template：红了 3 条，必须红的都在内
· 基线（packages/server：src/__tests__/dep-rules.test.ts）…
  全绿，13 条
  ✓ dep-rules-store-allow-kernel：红了 5 条，必须红的都在内
  ✓ dep-rules-api-any-root：红了 1 条，必须红的都在内
  ✓ dep-rules-same-layer：红了 4 条，必须红的都在内
  ✓ dep-rules-setup-allowlist：红了 1 条，必须红的都在内
  ✓ dep-rules-no-masking：红了 1 条，必须红的都在内
  ✓ dep-rules-kernel-allow-api：红了 2 条，必须红的都在内
· 基线（packages/server：src/__tests__/prove-tools.test.ts）…
  全绿，13 条
  ✓ mutate-judge-ignore-load-error：红了 1 条，必须红的都在内
  ✓ mutate-judge-ignore-survivor：红了 1 条，必须红的都在内
  ✓ prove-report-load-error：红了 1 条，必须红的都在内
  ✓ prove-mutation-count：红了 1 条，必须红的都在内
· 基线（packages/server：src/store/__tests__/migrate.test.ts）…
  全绿，9 条
  ✓ migrate-guard-off：红了 3 条，必须红的都在内
  ✓ migrate-guard-env：红了 1 条，必须红的都在内
  ✓ migrate-guard-strict：红了 3 条，必须红的都在内
  ✓ migrate-009-runs-column：红了 1 条，必须红的都在内
· 基线（packages/server：src/cli/__tests__/doctor-database.test.ts）…
  全绿，2 条
  ✓ doctor-db-version-pure：红了 2 条，必须红的都在内
  ✓ doctor-db-version-wire：红了 1 条，必须红的都在内
· 基线（packages/server：src/providers/__tests__/rate-limit.test.ts）…
  全绿，15 条
  ✓ ratelimit-any-status：红了 2 条，必须红的都在内
  ✓ ratelimit-retry-after-seconds：红了 3 条，必须红的都在内
  ✓ ratelimit-header-case：红了 1 条，必须红的都在内
  ✓ ratelimit-reset-ignore-now：红了 2 条，必须红的都在内
  ✓ ratelimit-message-pattern：红了 1 条，必须红的都在内
· 基线（packages/server：src/providers/__tests__/rate-limit.test.ts src/services/__tests__/llm-client-retry.test.ts src/kernel/__tests__/rate-limit-event.test.ts）…
  全绿，24 条
  ✓ ratelimit-notify-off：红了 6 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/llm-client-retry.test.ts）…
  全绿，8 条
  ✓ ratelimit-hint-off：红了 1 条，必须红的都在内
  ✓ ratelimit-hint-twice：红了 1 条，必须红的都在内
  ✓ ratelimit-observer-wire：红了 1 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/rate-limit-event.test.ts）…
  全绿，1 条
  ✓ ratelimit-loop-event：红了 1 条，必须红的都在内
· 基线（packages/web：src/hooks/__tests__/run-ux.test.ts）…
  全绿，30 条
  ✓ web-ratelimit-thinking：红了 1 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/usage-cost.test.ts）…
  全绿，11 条
  ✓ cost-cached-price：红了 3 条，必须红的都在内
  ✓ cost-null-to-zero：红了 3 条，必须红的都在内
  ✓ cost-pricing-validation：红了 2 条，必须红的都在内
  ✓ cost-engine-wire：红了 1 条，必须红的都在内
  ✓ cost-client-pricing：红了 2 条，必须红的都在内
  ✓ cost-store-column：红了 4 条，必须红的都在内
  ✓ web-cost-unpriced-as-zero：红了 1 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/settings-llm-pricing.test.tsx）…
  全绿，5 条
  ✓ web-pricing-negative：红了 1 条，必须红的都在内
  ✓ ratelimit-fetch-unwrap-openai：红了 2 条，必须红的都在内
  ✓ ratelimit-fetch-unwrap-anthropic：红了 1 条，必须红的都在内
  ✓ ratelimit-fetch-status：红了 4 条，必须红的都在内
  ✓ ratelimit-ms-header：红了 5 条，必须红的都在内
  ✓ web-ratelimit-sdk-branch：红了 1 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/chat-markdown.test.tsx）…
  全绿，13 条
  ✓ markdown-glyph-delay：红了 1 条，必须红的都在内
  ✓ regression-threshold：红了 2 条，必须红的都在内
  ✓ regression-anchor-skip：红了 2 条，必须红的都在内
  ✓ regression-path-exists：红了 1 条，必须红的都在内
  ✓ regression-gaps-skip：红了 2 条，必须红的都在内
  ✓ regression-index-orphan：红了 2 条，必须红的都在内
· 基线（packages/server：src/__tests__/build-info-script.test.ts）…
  全绿，5 条
  ✓ buildinfo-accept-any-head：红了 1 条，必须红的都在内
  ✓ buildinfo-dirty-untracked：红了 2 条，必须红的都在内
  ✓ buildinfo-not-in-repo-guess：红了 2 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/build-info.test.ts）…
  全绿，6 条
  ✓ buildinfo-normalize-commit：红了 1 条，必须红的都在内
  ✓ buildinfo-normalize-dirty：红了 1 条，必须红的都在内
  ✓ buildinfo-cache-miss：红了 1 条，必须红的都在内
  ✓ buildinfo-started-at-now：红了 2 条，必须红的都在内
  ✓ buildinfo-describe-why：红了 1 条，必须红的都在内
  ✓ health-pid-wrong：红了 1 条，必须红的都在内
  ✓ health-started-at-now：红了 1 条，必须红的都在内
· 基线（packages/web：src/hooks/__tests__/process-identity.test.ts）…
  全绿，5 条
  ✓ web-build-claim-dirty：红了 1 条，必须红的都在内
  ✓ web-build-unknown-hidden：红了 1 条，必须红的都在内
· 基线（packages/web：src/hooks/__tests__/process-identity.test.ts src/pages/__tests__/settings-platform-identity.test.tsx）…
  全绿，8 条
  ✓ web-identity-legacy-rows：红了 2 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/settings-platform-identity.test.tsx）…
  全绿，3 条
  ✓ web-identity-build-row：红了 2 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/data-dir-guard.test.ts）…
  全绿，16 条
  ✓ datadir-verdict-always-ok：红了 3 条，必须红的都在内
  ✓ datadir-ignore-explicit：红了 2 条，必须红的都在内
  ✓ datadir-ignore-exists：红了 1 条，必须红的都在内
  ✓ datadir-ignore-allow：红了 3 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/data-dir-guard.test.ts src/cli/__tests__/doctor-paths.test.ts）…
  全绿，21 条
  ✓ datadir-root-detect-and：红了 10 条，必须红的都在内
  ✗ datadir-exists-always：存活——这些仍然绿着：库文件已经存在 → exists 为真
  ✓ datadir-getdb-no-guard：红了 1 条，必须红的都在内
· 基线（packages/server：src/cli/__tests__/doctor-paths.test.ts）…
  全绿，5 条
  ✓ datadir-doctor-hardcoded-dir：红了 2 条，必须红的都在内
  ✓ datadir-doctor-hardcoded-skills：红了 1 条，必须红的都在内
  ✓ datadir-doctor-ignore-dotenv：红了 1 条，必须红的都在内
  ✓ datadir-env-dotenv-overrides：红了 1 条，必须红的都在内
· 基线（packages/server：src/skill-runtime/__tests__/skill-importer-secrets.test.ts）…
  全绿，9 条
  ✓ import-secrets-never-check：红了 9 条，必须红的都在内
  ✓ import-secrets-ignore-names：红了 3 条，必须红的都在内
  ✓ import-secrets-scan-tests：红了 1 条，必须红的都在内
  ✓ import-secrets-scan-binary：红了 1 条，必须红的都在内
· 基线（packages/server：src/security/__tests__/secret-shapes.test.ts）…
  全绿，5 条
  ✓ secret-name-env-variants：红了 1 条，必须红的都在内
· 基线（packages/server：src/security/__tests__/secret-shapes.test.ts src/skill-runtime/__tests__/skill-importer-secrets.test.ts）…
  全绿，14 条
  ✓ secret-name-templates：红了 2 条，必须红的都在内
  ✓ secret-shape-line-number：红了 3 条，必须红的都在内
  ✓ secret-shape-no-assignment：红了 1 条，必须红的都在内
· 基线（packages/server：src/api/__tests__/skill-import-secrets.test.ts）…
  全绿，2 条
  ✓ import-secrets-route-truthy：红了 1 条，必须红的都在内
  ✓ reconcile-drops-secret-rules：红了 1 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/user-input-persistence.test.ts）…
  全绿，3 条
  ✓ userinput-no-content：红了 2 条，必须红的都在内
  ✓ userinput-ledger-not-tracked：红了 1 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/user-input-persistence.test.ts src/kernel/__tests__/user-input-persistence-off.test.ts）…
  全绿，4 条
  ✓ userinput-no-settle：红了 2 条，必须红的都在内
  ✓ userinput-reconcile-skip：红了 1 条，必须红的都在内
  ✓ userinput-inject-no-inputid：红了 1 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/user-input-ledger.test.ts）…
  全绿，4 条
  ✓ userinput-diff-ignores-delivered：红了 2 条，必须红的都在内
  ✗ web-undelivered-needs-trigger：存活——这些仍然绿着：没有"没送达"的事件 → 空
· 基线（packages/web：src/hooks/__tests__/run-ux.test.ts src/pages/__tests__/chat-undelivered-input.test.tsx）…
  全绿，33 条
  ✓ web-undelivered-no-trigger：红了 4 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/chat-undelivered-input.test.tsx）…
  全绿，3 条
  ✓ web-undelivered-no-restore：红了 2 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/evolution-no-change.test.ts）…
  全绿，10 条
  ✓ evo-nochange-never-trace：红了 6 条，必须红的都在内
  ✓ evo-nochange-skip-word-kept：红了 2 条，必须红的都在内
  ✓ evo-nochange-skip-sentence-dropped：红了 1 条，必须红的都在内
  ✓ evo-nochange-invalid-as-skip：红了 1 条，必须红的都在内
  ✓ evo-nochange-garbage-as-skip：红了 1 条，必须红的都在内
  ✓ evo-nochange-wrong-stage：红了 1 条，必须红的都在内
  ✓ evo-nochange-outcome-kind：红了 4 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/evolution-no-change-event.test.ts）…
  全绿，2 条
  ✓ evo-nochange-engine-no-outlet：红了 1 条，必须红的都在内
  ✗ web-evo-note-needs-event：存活——这些仍然绿着：没有这种事件 → 空
  ✓ web-evo-note-bad-payload：红了 1 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/chat-evo-no-change.test.tsx）…
  全绿，2 条
  ✓ web-chat-no-evo-note：红了 2 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/evolution-decision-reason.test.ts）…
  全绿，12 条
  ✓ evo-reason-dropped：红了 8 条，必须红的都在内
  ✓ evo-reason-not-trimmed：红了 1 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/evolution-decision-reason.test.ts src/services/__tests__/evolution-invariants.test.ts）…
  全绿，20 条
  ✗ evo-adoption-not-written：存活——这些仍然绿着：采纳记录写不进去
  ✓ evo-adoption-no-hash：红了 2 条，必须红的都在内
  ✓ evo-adoption-no-prev-version：红了 2 条，必须红的都在内
  ✓ evo-reason-not-settled：红了 4 条，必须红的都在内
  ✓ evo-adoption-write-fails-run：红了 1 条，必须红的都在内
· 基线（packages/server：src/api/__tests__/evolution-decide-reason.test.ts）…
  全绿，5 条
  ✓ route-reason-nonstring-ok：红了 1 条，必须红的都在内
  ✓ route-reason-always-key：红了 1 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/evolution-decision-reason.test.ts src/api/__tests__/evolution-decide-reason.test.ts）…
  全绿，17 条
  ✓ adoption-store-no-skill-filter：红了 3 条，必须红的都在内
  ✓ adoption-store-bad-entries-kept：红了 1 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/evolution-decision-reason.test.tsx）…
  全绿，5 条
  ✓ web-reason-always-sent：红了 2 条，必须红的都在内
  ✓ web-reason-not-trimmed：红了 2 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/skills-history-adoptions.test.tsx）…
  全绿，3 条
  ✓ web-adoptions-not-shown：红了 2 条，必须红的都在内
  ✓ web-adoptions-no-reason-fallback：红了 1 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/evolution-experience-fingerprint.test.ts）…
  全绿，7 条
  ✓ evo-fp-not-recorded-revision：红了 4 条，必须红的都在内
  ✓ evo-fp-not-recorded-new：红了 2 条，必须红的都在内
  ✓ evo-fp-sanitize-drops：红了 6 条，必须红的都在内
  ✓ evo-stale-always-fresh：红了 3 条，必须红的都在内
  ✓ evo-stale-ignores-missing：红了 1 条，必须红的都在内
  ✓ evo-stale-new-pending-stale：红了 1 条，必须红的都在内
  ✓ evo-stale-old-marked-fresh：红了 1 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/evolution-experience-stale.test.tsx）…
  全绿，2 条
  ✓ web-stale-tag-never：红了 1 条，必须红的都在内
  ✓ web-stale-dialog-never：红了 1 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/memory-superseded.test.ts）…
  全绿，13 条
  ✓ mem-superseded-no-downweight：红了 2 条，必须红的都在内
  ? mem-superseded-flag-dropped：无效——packages/server/src/services/__tests__/memory-superseded.test.ts：Transform failed with 1 error:
  ✗ mem-superseded-block-unbounded：存活——这些仍然绿着：检索降权；回话里说明
  ✓ mem-superseded-fact-counted：红了 1 条，必须红的都在内
  ✓ mem-strip-noop：红了 5 条，必须红的都在内
  ✓ mem-keep-drops-carried：红了 1 条，必须红的都在内
  ✓ mem-keep-drops-new：红了 2 条，必须红的都在内
  ✗ mem-keep-always-block：存活——这些仍然绿着：只修正一两处、没有整条消失 → 不多加这一段
  ✓ evo-rewrite-plain-write：红了 2 条，必须红的都在内
  ✓ dream-audit-shows-superseded：红了 1 条，必须红的都在内
  ✓ mem-distill-shows-superseded：红了 1 条，必须红的都在内
  ✓ mem-tool-no-suffix：红了 1 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/trigger-heartbeat.test.ts src/kernel/__tests__/trigger-heartbeat-engine.test.ts）…
  全绿，9 条
  ✓ trigger-session-busy-ignored：红了 4 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/trigger-heartbeat.test.ts）…
  全绿，6 条
  ✓ trigger-session-check-unconditional：红了 1 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/trigger-heartbeat.test.ts src/services/__tests__/trigger-service.test.ts）…
  全绿，22 条
  ✓ trigger-skip-keeps-due：红了 2 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/trigger-heartbeat.test.ts src/api/__tests__/trigger-guards.test.ts）…
  全绿，12 条
  ✗ trigger-skip-logged-as-started：存活——这些仍然绿着：webhook：第一次触发
· 基线（packages/server：src/kernel/__tests__/trigger-heartbeat-engine.test.ts）…
  全绿，3 条
  ✓ engine-session-active-any-run：红了 1 条，必须红的都在内
· 基线（packages/server：src/api/__tests__/trigger-guards.test.ts）…
  全绿，6 条
  ✓ entry-trigger-no-session-guard：红了 1 条，必须红的都在内
  ✓ entry-trigger-no-continue：红了 1 条，必须红的都在内
  ✓ engine-continue-ignored：红了 1 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/connectors-trigger-session.test.tsx）…
  全绿，9 条
  ✓ web-session-options-keep-automation：红了 3 条，必须红的都在内
  ✓ web-trigger-target-always-new：红了 3 条，必须红的都在内
  ✓ web-trigger-target-always-own：红了 3 条，必须红的都在内
  ✓ web-trigger-fetch-always：红了 2 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/session-groups.test.ts src/pages/__tests__/chat-session-groups.test.tsx）…
  全绿，20 条
  ✓ sess-group-pin-ignored：红了 8 条，必须红的都在内
  ✓ sess-group-active-collapse：红了 7 条，必须红的都在内
  ✓ sess-group-waiting-collapse：红了 5 条，必须红的都在内
  ✓ sess-group-manual-never-wakes：红了 2 条，必须红的都在内
  ✓ sess-group-auto-ignores-off：红了 2 条，必须红的都在内
  ✓ sess-group-no-earlier：红了 7 条，必须红的都在内
  ✗ sess-group-order-scrambled：存活——这些仍然绿着：固定 → 进行中 → 等你处理 → 今天 → 更早 → 已收起；空组不出现；各就各位
· 基线（packages/web：src/pages/__tests__/session-groups.test.ts）…
  全绿，12 条
  ✓ sess-prefs-bad-shape：红了 1 条，必须红的都在内
  ✓ sess-toggle-pin-append：红了 2 条，必须红的都在内
  ✓ sess-collapse-no-time：红了 2 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/chat-session-groups.test.tsx）…
  全绿，8 条
  ✓ web-sess-prefs-not-loaded：红了 5 条，必须红的都在内
  ✓ web-sess-prefs-not-saved：红了 4 条，必须红的都在内
  ✓ web-sess-collapsed-open：红了 3 条，必须红的都在内
· 基线（packages/server：src/api/__tests__/pending-overview.test.ts）…
  全绿，3 条
  ✓ questions-pending-no-context：红了 1 条，必须红的都在内
  ✓ triggers-exec-status-ignored：红了 1 条，必须红的都在内
  ✓ triggers-exec-no-limit：红了 1 条，必须红的都在内
  ✗ triggers-exec-not-newest-first：存活——这些仍然绿着：把所有触发器的执行记录合在一起
  ✓ triggers-exec-no-trigger-meta：红了 1 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/dashboard-pending-decisions.test.tsx）…
  全绿，11 条
  ✓ web-pending-all-or-nothing：红了 8 条，必须红的都在内
  ✓ web-pending-shows-when-empty：红了 1 条，必须红的都在内
  ✓ web-pending-hide-partial-only：红了 1 条，必须红的都在内
  ✓ web-pending-failures-any-status：红了 1 条，必须红的都在内
  ✓ web-pending-proposal-link：红了 1 条，必须红的都在内
  ✓ web-pending-question-link：红了 2 条，必须红的都在内
· 基线（packages/web：src/components/__tests__/diff-comments.test.ts src/components/__tests__/diff-with-comments.test.tsx src/pages/__tests__/approvals-line-comments.test.tsx）…
  全绿，20 条
  ✓ diff-rows-add-no-line：红了 9 条，必须红的都在内
· 基线（packages/web：src/components/__tests__/diff-comments.test.ts src/components/__tests__/diff-with-comments.test.tsx）…
  全绿，16 条
  ✓ diff-rows-del-no-line：红了 4 条，必须红的都在内
· 基线（packages/web：src/components/__tests__/diff-with-comments.test.tsx）…
  全绿，6 条
  ✓ diff-rows-context-commentable：红了 2 条，必须红的都在内
  ✓ diff-feedback-no-line-ref：红了 6 条，必须红的都在内
· 基线（packages/web：src/components/__tests__/diff-comments.test.ts）…
  全绿，10 条
  ✓ diff-merge-over-budget：红了 2 条，必须红的都在内
· 基线（packages/web：src/components/__tests__/diff-comments.test.ts src/pages/__tests__/approvals-line-comments.test.tsx）…
  全绿，14 条
  ✓ diff-room-ignores-comments：红了 3 条，必须红的都在内
  ✓ web-diff-empty-note-kept：红了 1 条，必须红的都在内
  ✓ web-diff-no-comment-limit：红了 1 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/approvals-line-comments.test.tsx）…
  全绿，4 条
  ✓ web-chat-reject-drops-notes：红了 1 条，必须红的都在内
  ✓ web-approvals-reject-drops-notes：红了 2 条，必须红的都在内
· 基线（packages/web：src/hooks/__tests__/run-ux.test.ts src/pages/__tests__/chat-evidence-preview.test.tsx）…
  全绿，35 条
  ✓ web-evidence-not-on-card：红了 6 条，必须红的都在内
  ✗ web-evidence-any-payload：存活——这些仍然绿着：载荷不成形（没有编号 / 编号不是字符串）→ 不挂
· 基线（packages/web：src/pages/__tests__/chat-evidence-preview.test.tsx）…
  全绿，5 条
  ✓ web-evidence-link-hidden：红了 4 条，必须红的都在内
  ✓ web-live-no-runid：红了 4 条，必须红的都在内
  ✓ web-evidence-cap-small：红了 1 条，必须红的都在内
  ? web-evidence-no-truncate-note：无效——packages/web/src/pages/__tests__/chat-evidence-preview.test.tsx：Transform failed with 1 error:
  ✓ mutate-save-wrong-root：红了 1 条，必须红的都在内
  ✓ mutate-save-flag-only：红了 1 条，必须红的都在内
  ✓ mutate-report-no-commit：红了 1 条，必须红的都在内
  ✓ mutate-report-drops-lines：红了 1 条，必须红的都在内

结果：杀死 189 / 存活 10 / 无效 2 / 共 201；还原后核对 201 个文件，哈希全部一致。
```
