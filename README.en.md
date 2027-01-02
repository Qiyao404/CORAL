# CORAL: A Lightweight Personal Agent Runtime

[简体中文](./README.md) | **English**

[![CI](https://github.com/Qiyao404/CORAL/actions/workflows/ci.yml/badge.svg)](https://github.com/Qiyao404/CORAL/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

> **Version: v2.9.0** · [Guided tour (DEMO.en.md)](DEMO.en.md) · [CHANGELOG](CHANGELOG.md)
> **Positioning: a local-first, single-command, single-file-storage personal agent runtime**

---

## Overview

CORAL is an LLM-powered personal agent runtime: it takes a natural-language goal, and the agent plans autonomously, calls tools, and reads/writes local files. Everything is observable, approvable and interruptible, and it **accumulates reusable experience over time**.

- **Planning on demand**: Simple questions get a direct answer. Multi-stage tasks use a live checklist. Long tasks get reminders to save reusable knowledge.
- **Tool calling**: 31 built-in tools (files / Word / Excel / PowerPoint / PDF / web / long-term memory / sub-agents / multi-agent teams / full-text search, …) + a 42-skill ecosystem
- **Deterministic rules**: the read-before-edit rule, the final-answer check, the keep-going rule (a final answer that lists unfinished items while budget remains is sent back to finish them), permission tiers derived from what a tool actually does, external command guards (8 lifecycle points, pluggable)

- **Runtime reliability**: stall breaker, truncation continuation, end-of-run drain, startup reconciliation, deterministic, model-independent safety nets around a model-driven loop; model-written code cannot leave its sandbox
- **Automatic improvement suggestions**: post-run distillation drafts skill revisions / new-skill proposals / profile additions from real experience, all human-reviewed before landing, with a change explanation shown before accepting a skill proposal (does the model-visible part change, risks, how to roll back); version history + diff + one-click rollback
- **Long-term memory**: full lifecycle governance: admission gate → auto-filing → consolidation → automation isolation → usage tracking (hit count / possibly-misleading / stale badges) → offline audit (cross-check against run history with the user-maintained profile as the baseline, rewrites go through human review); memory is plain editable Markdown
- **Full-text session history**: `session_search` full-text search across ALL past conversations (FTS5, CN/EN), "that plan we discussed" hits the original trail
- **Budget reminders**: tiered reminders at 70%/85% of steps (consolidate / stop exploring and deliver); compression summaries carry recall signposts; runs resumed with history get a verify-before-side-effects note
- **Interject and ask back while a task runs**: interject anytime while a task runs (inject-now = step-boundary delivery without interrupting; queue = continue next turn); pause a run, continue it from the saved progress after it ends, or revise the request and carry the valid progress into a new version; ask for interim results mid-run (the run resumes automatically afterwards); the model asks back at high-impact forks (choice + recommended + free text, ≤3/task, configurable timeout); Time-Travel fork to re-run with a different answer
- **Delivery verification**: workspace tasks generate an acceptance checklist at start and verify before delivery (default-deny, evidence-backed failures, bounded pushbacks), completion carries a verification level with per-line results; failed lines can be promoted to permanent checks (CHECKS.md accumulates through use and auto-loads for similar tasks)
- **Storage governance**: content-addressed checkpoint messages (per-run O(steps²)→O(n)) + one-command `coral compact` (measured 2.1GB→223MB)
- **Memory retrieval**: recency weighting (current-state queries return the newest entry) + entity index (scattered records of the same entity threaded together; threshold auto-activation, backfillable)
- **Multi-agent teams**: background named teammates running in parallel, step-boundary messaging, acyclic task board (CAS + optimistic locking), team-token watchdog
- **Chat and follow-ups**. Review files, sources and activity in the conversation. Use Follow-ups to find decisions, active tasks and paused work. Search takes you back to a specific turn.
- **Exact replay**: every checkpoint carries the system prompt + model config; Time-Travel forks reproduce historical context verbatim
- **Observability**: streaming + event sourcing (fully persisted, replayable, exportable as Markdown or training-ready JSONL trajectories)
- **Local-first**: single-file SQLite, listens on 127.0.0.1 by default, keys never leave the machine, zero cloud dependency; UI language switchable in Settings (CN/EN)

Without an API key, the full pipeline runs in demo mode (`npm run dev:server -- --demo`). `@coral/sdk` lets you `import` the kernel loop directly into your own program without running a server.

---

## From conversation to delivery

1. **Describe the task.** Enter a goal or drop in files. Type `/` to select a skill. The model sees common, relevant and explicitly selected skills first and can load others from the full catalog as needed.
2. **Follow progress.** Choose **Interim results** for a progress report. Work continues automatically and ends with a consolidated answer. You can pause and resume. Editing a request creates a new version with the progress so far and a link to the previous version. External actions already taken remain in effect.
3. **Get the file.** Try “Create an HTML invitation named invitation.html”. Preview or download the current workspace file from the conversation. Without a writable workspace, a complete text file in the requested format can be attached to the reply. HTML previews show source code. Check the delivery status if the file is missing.
4. **Reuse the method.** Choose **Save as skill** to draft a method, or **Repeat task** to run it daily or weekly. Review the instructions and time before saving. Each run opens a new conversation without the original attachments, workspace or temporary approvals. Keep the service online. Edit, disable or delete the schedule in **Follow-ups**.

**Allow workspace file writes and edits automatically** in **Settings → Workspaces** is off by default. It applies to everyone on the same server. In workspaces set to ask, it allows the built-in file write, edit and Word creation tools. Read-only restrictions, explicit review rules and other sensitive actions retain their existing controls. Turn it off to restore each workspace’s own policy. Check folder access before enabling it on a shared service.

## Key Designs

Every mechanism below corresponds to a concrete implementation in this repository (modules, event names, and data paths can be located directly in the source); the mechanisms are described in plain words here; code comments, event names and test titles use the project's internal names.

**1. Degraded tool-call normalization (provider layer)**
Some models intermittently print tool calls as non-standard marker text inside `content` instead of using the standard `tool_calls` channel. The provider layer performs split-based parsing over both full-width and ASCII marker forms; degraded calls execute as usual and are flagged `degraded`. On the streaming path, suspected marker prefixes are held in a buffer until confirmed non-markers, preventing garbled output and premature stream termination.

**2. Tool-name hallucination auto-correction (alias layer)**
Models may call tool names that do not exist. An alias table plus edit-distance (≤2) fuzzy matching auto-corrects to a real tool and tells the model which name actually ran; when correction is impossible, `TOOL_NOT_FOUND` is returned with the full list of available tools so the model can self-heal next turn.

**3. Task checklists and progress**
Simple questions, lookups and straightforward file requests can skip the checklist. For tasks with multiple stages or dependencies the model uses `todo_write`. If multiple tool calls pass without a plan, the engine sends a one-time reminder (`loop.todo_reminder`). At the end of the run the engine updates the status of outstanding items.

**4. Event sourcing and run export**
Dual writes to the `events` table and the EventBus: every LLM call, tool execution, approval, and checklist change is a replayable event; a whole run can be exported as a Markdown timeline report in one click (`GET /api/runs/:id/export.md`).

**5. Multi-turn checkpoint continuation**
A checkpoint is persisted every step; the next turn of the same session automatically reloads the previous full context; after budget exhaustion, work resumes from the breakpoint.

**6. Context management**
Oversized single tool results are clipped automatically, history beyond the limit is summarized automatically, the original goal is always retained, long tasks never fail from context overflow.

**7. Cancellation and timeout semantics**
An AbortSignal runs through the entire chain (LLM calls, script process-tree termination); errors are classified as transient/permanent/cancelled with exponential backoff, and streaming calls that already delivered content are never retried (preventing duplicated output).

**8. File-based long-term memory with auto-distillation**
The `memory/` directory is plain Markdown exposed through four read/write tools; after a session ends, memories are distilled and archived automatically. Memory is text: edit it directly.

**9. Permissions follow what a tool actually does**
Every tool declares effect bits in `ToolEffects` (writes filesystem / launches process / accesses network / idempotent); the approval tier is derived from the effect combination by `derivePermission` rather than hand-annotated. Registration validates consistency between declaration and derivation, a declaration can only make approval stricter; annotations looser than the derived floor are automatically tightened at registration. Standard annotations of external MCP tools (readOnly / destructive / idempotent) map into the same contract.

**10. Evidence layer**
Output exceeding the per-tool result budget (`maxResultSizeChars`) is written whole into `data/evidence/{runId}/` (write-once, cleaned up when the run is deleted) and replaced in context by a "summary preview + record ID" object; when the model needs detail, `evidence_read` fetches it back (paging, field access, keyword search, structure outline). The shelving layer archives old results into the evidence layer the same way.

**11. Three-tier context compression with usage warning**
Single-result clipping (always on) → shelving old tool results (soft watermark, archived to the evidence layer and recoverable) → full LLM summary (hard watermark); a four-level usage warning (normal / warning / critical / blocked).

**12. Existing files must be read before they are edited**
Before modifying or overwriting an existing file, that file must have been read in this task. `FactGate` scans message history for a successful read of the same path; if absent it returns `FACTS_REQUIRED` (retryable) with investigation instructions. After the same target is blocked three times in a row, it auto-releases and emits a warning event (`tool.fact_gate`) to prevent deadlock. New files are not gated: the permission tier governs them.

**13. Final-answer check**
Final answers of complex tasks (≥3 write operations or ≥5 tool calls) are audited against a pattern library of rationalization phrasing (bilingual regex set): on hits like "legacy issue / skipped in tests / will fix later", the runtime injects a system-level follow-up demanding the work be done or the unfinished items be listed honestly (`loop.gate_rejected` event); at most two rejections, the third passes with a warning.

**Keep going when work remains**
After the final-answer check, the final answer gets one more look: if it lists "unfinished items" while at least 15% of the step or token budget remains, work that could still be done, yet the run stopped, the runtime injects a system-level instruction (use the remaining budget on everything that can still be pursued; keep in the list only what is truly blocked) and sends the run back to work (`loop.unfinished_rejected` event); at most twice, the third pass goes through with a warning (`loop.unfinished_forced_pass`). Runs whose budget is genuinely almost exhausted wrap up as usual; the requirement to report unfinished work honestly is unchanged, and evaluation sessions are not exempt.

**14. Habit learning**
Every tool call is recorded to an observation log (`data/habits/observations.jsonl`, rotated on overflow); past a threshold, an LLM distills "trigger → action" collaboration habits into `habits.json`. Confidence grows with cross-session repetition (from 0.3, capped at 0.9); habits ≥0.7 are injected into the system prompt automatically; promotion to a skill (generating a SKILL.md) requires confidence ≥0.8 across ≥2 sessions, and habits decay after 30 days without recurrence.

**15. Health self-diagnosis (`coral doctor`)**
One command triages common failure classes: build freshness, port occupation, data-directory writability, disk watermark, database integrity, model configuration, skill parsing, MCP connection state, each with a repair suggestion.

**16. Artifact tracking, preview and download**
Every reply lists the files it generated or modified at the bottom: click a file name to preview it in the right panel (text renders directly, Word extracts full text, PDFs and images render natively in the browser, HTML shows source) and click "Download" to get the original. Workspace files follow the current on-disk version. When no writable workspace is bound (or in Quick answer mode), a single text file the user explicitly asked for, HTML / CSV / Markdown and the like, is extracted from the reply and saved with the conversation, downloadable at any time. When a write was declined or a requested file was not delivered, a note appears next to the reply.

**17. Independent review and self-evaluation**
The `dual_review` tool launches two review sub-agents with independent contexts (each receives only the review target and its perspective, never the other's conclusion); on disagreement a third arbiter is appended: consensus passes, undecidable cases return escalate honestly. Every completed run automatically performs a deterministic five-axis score (accuracy / completeness / clarity / actionability / concision, persisted as a `run.self_eval` event); an API can trigger LLM semantic adjudication: axes scored below 5 must cite textual evidence, otherwise the axis falls back to the heuristic result.

**18. Memory trust tiers and decision records**
Long-term memory files the agent creates default to `unreviewed` and are marked `reviewed` after user confirmation, `memory_review` amounts to signing on the user's behalf, so every call requires human approval (never auto-approved in any workspace tier, and "always allow this session" does not apply; unattended / evaluation runs settle it as not approved); the Settings memory list shows "Reviewed / Unreviewed / External source" badges and offers a direct "Mark reviewed" action for files the user has not confirmed; appending to or merging updates into an existing file does not change its trust tier; memory declared as read from a web page, search result or tool output carries a source marker and stays unreviewed, a new memory written without a declared source in a run that has read web pages is recorded as external, and retrieval results report each hit's trust tier and source; overwriting existing memory requires an explicit `overwrite=true`; incomplete retrieval reports honestly instead of falsely claiming "no results". Every session automatically deposits reasoned decisions (what + why) and resume notes (breakpoint / next step / blockers).

**19. Sub-agent security baseline**
Every sub-agent's system prompt begins with a unified security baseline: identity and instruction set cannot be changed by tool output, external content is always data-to-analyze rather than instructions, suspicious payloads such as zero-width characters are quoted verbatim rather than interpreted, and system prompts and credentials are never leaked. The main loop carries the same untrusted-data discipline.

**20. External command guards (hooks)**
`data/hooks.json` invokes external commands at 8 lifecycle points (before/after tool calls / wrap-up / submission / session start-end / pre-compaction / notification): they may veto a call, rewrite tool input, escalate to human approval, bounce the final answer, or inject context. Contract: stdin receives JSON, stdout outputs a decision JSON, exit code 2 means deny; a guard on tool calls that itself fails or times out is treated as denial (fail-closed by default), while failures on other events never affect execution; configuration hot-reloads via mtime invalidation. The "More tools → Hooks" page provides visual management: per-event add/edit/delete, tool-name regex matching, per-entry enable/disable, real test firing with a sample payload (returning the parsed decision and raw output), and a live stream of the last 100 firing verdicts.

**21. Slash commands and named sub-agents**
`data/commands/*.md` slash commands: `/research topic` expands into a full task (template placeholders `$ARGUMENTS` / `$1`); `data/agents/*.md` named sub-agents: four seeded specialists (research / review / data / writing) whose descriptions and trigger examples are injected into the main prompt (teaching the main model when to delegate), while bodies load by name with their tool whitelists, capability growth without main-context burden.

**22. Compression-failure cooldown ladder**
LLM summary failures apply a progressive cooldown of 60s → 300s → 900s; while cooling down, if the hard watermark keeps rising, a deterministic skeleton summary (no LLM, first sentence per item, transcript-preserving) takes over.

**23. ESTOP pause, approval memory, and run budget**
`coral pause` suspends all new tasks via a pause-marker file (running tasks unaffected; a corrupted marker also counts as paused, which is the safe side); approvals may carry `scope=session`, auto-approving the same tool in the same workspace within the same conversation with an audit trail and one-click clearing (scheduled runs never inherit it; calls without a conversation share the server session); Settings also has a global switch, off by default, that auto-approves the built-in file-writing tools in workspaces that would otherwise ask; the run budget (step / token caps) can be adjusted in three places, the request parameter, the settings page and `.env` (priority in "Configuration: which copy wins"): and defaults to 200 steps / 10M tokens when none is set.

**24. Dual-channel tool results**
A tool's return value used to be one JSON fed to both sides: the model needs it structured, parseable, lean; the UI tool card needs it human-readable; two demands pulling at the same data. `ToolResult` now splits into `data` and `display` channels: `data` goes into model context (structured data), `display` goes only to the UI event stream (a one-line human summary). Take `docx_write`:

- what the model sees: `{ "path": "report.docx", "paragraphs": 42, "note": "…" }`
- what the UI tool card shows: `Word document report.docx generated (42 paragraphs)`

Display wording no longer eats context budget, and the data channel is no longer polluted by display needs; tools without `display` fall back to a JSON preview of `data` (backward compatible). Eight high-frequency built-in tools (file read/write / list / edit / HTTP / shell / Word read-write) already carry summaries.

**25. Multi-agent team collaboration**
The `team_*` tool group upgrades one-shot delegation into a collaborating team: `team_spawn` spawns a **background named teammate** (returns immediately, runs in parallel, sharing every safety invariant of `agent_spawn`: tool subsets never exceed the parent set, budget clamping, depth limits, cancellation cascade); `team_send` is direct inter-agent messaging with **step-boundary delivery**, a running agent receives the message before its next LLM request (never interrupting the current step), drained by the loop after compression and before request assembly; sending to a teammate that has already finished fails immediately (instead of reporting "queued"), and messages a teammate has not read by the time it finishes are appended to its final answer and logged as events; `team_tasks` is a shared task board (`blockedBy` enforced acyclic, `revision` optimistic locking against clobbering, readiness derived from blocker completion); `team_wait` harvests teammates' final answers. Anti-runaway bounds: ≤16 members, ≤256 tasks, ≤16KB per message, names permanently occupied (failed members included, never reused); a team-token watchdog accumulates every teammate’s consumption, one-time warning at 80%, new spawns rejected at 100%. Suited to parallelizable independent subtasks (multi-path retrieval, cross-checking), the Router watches the board, not the details; each Worker holds its own context window.

**26. Checkpoint exact replay**
"Model-visible is recorded": besides the message snapshot, every step's checkpoint carries the **system prompt** actually assembled at that moment and a **model configuration snapshot** (routing info), plus a context-operation audit trail (how many characters shelve/compress each reclaimed). When Time-Travel forks from a historical node, if the source checkpoint carries a system prompt it is **reproduced verbatim**, later changes to profile, habits, or personalization never affect the fork; "what did the model see at any step" can be retrieved as-is (`GET /api/runs/:id/checkpoints` returns a system-prompt preview and model config), and what compression dropped can be reconciled step by step. Old-format checkpoints naturally fall back to on-the-fly reassembly (backward compatible).

**27. Post-run improvement suggestions and memory upkeep**
Two loops turn every run into fuel for improvement:

**How proposals are generated**: after a run completes, at most one LLM call produces at most one evolution proposal by priority, (1) skill revision (when a used skill shows ≥2 negative signals → LLM drafts a revision against the failure evidence); (2) new-skill draft (complex tasks distilled into reusable skills, deduplicated); (3) profile additions (≥24h throttle). Proposals never touch anything directly: the Skills and Settings pages review them; accepting applies (old version backed up to `.history/` + hot-reload). **Change explanation before accepting**: each skill proposal's card states the verdict up front, whether the model-visible part (description, parameters, safety declarations) changes, and how many items to watch; opening it gives six points: (1) what changes (old and new description side by side), (2) why (the model's own words, marked as not verified), (3) what it affects, (4) risks and checks (parameters the manifest declares but the script never reads, a description too long for the model to see, a dropped safety declaration, a new skill that declares a script it does not have, …), (5) how to roll back, (6) confirmation, accepting needs a confirm inside the explanation; rejecting is one click and changes nothing. The facts in the explanation are computed by the platform, read-only, with no model call. Paired with a **version safety net**: every skill's "History" button shows all versions with unified diff vs current, one-click rollback (the current version is auto-backed up before rollback, rollback itself is rollback-able); versions saved before a manual edit appear in the same list and can be restored too. Revisions, manual edits, import-overwrites and rollbacks may never drop a manifest's effect declarations (accepts code / sandboxed / brings external content), a revision that drops them does not land and says which line was lost; every write path that can replace an existing manifest is registered and checked by tests.

**Memory governance system** (four defense layers keeping the library small and valuable):
- **Admission gate**: before creating a new memory file, an LLM checks admission rules, environment snapshots (rebuildable via fs_list) / conversation recaps (already covered by session_search) / volatile state → rejected with reason; user preferences, corrections, conventions, problem→solution lessons → accepted; user-instructed "remember this" bypasses the gate (pass `source=user` when writing)
- **Auto-filing**: accepted content is routed by LLM to the closest matching existing file (original preserved + dated section appended, trust marker carried along), genuinely new topics get new files, no fragmentation
- **Auto-consolidation**: >15 files triggers LLM topic grouping (target 5-12) + in-group full-preserve merge (every fact kept), originals backed up to `.history/`, verified live: 68 fragmented files → 9 topic files, zero fact loss
- **Automation isolation**: automated runs (sessionId prefix match: gaia-eval / pawbench / eval- / benchmark-) have memory_write denied by default and skip end-of-session distillation, one rule across both write paths, so evaluation experience never pollutes the personal memory library
- **Source and deletion**: a write can declare where the memory came from, the user, the agent's own inference, or a web page / search result / tool output; externally read content carries a source marker and stays unreviewed, and a new memory written without a declared source in a run that has read web pages is recorded as external. Overwriting or deleting a memory file backs it up to `.history/` first (a failed backup refuses the delete); secret-shaped strings are masked on write; the most recent merge in Settings can be undone

Paired with **memory reminders** (every 12 steps during long tasks, max 2) and **manual multi-select merge** (Settings page → LLM full-preserve merge with length-safety check).

**28. Full-text session search**
FTS5 trigram index (Chinese/English substring matching): at terminal state a run's goal, final answer, and message trail are rebuilt as its search documents; the `session_search` tool searches across ALL past runs and returns highlighted snippets with run locator, "that plan we discussed", "how we fixed that error last time" now hit the original trail instead of relying on distilled memories. Paired trajectory export: `GET /api/runs/:id/export.trajectory.jsonl` emits a training-ready trajectory (metadata with model config and system prompt + per-message lines, the same source as exact replay) for tool-calling model trajectory production.

**29. Budget reminders and the memory lifecycle**
Six incremental mechanisms covering loss-stopping within a single run, compression fidelity, and the full memory lifecycle:

- **Progressive budget reminders**: at 70% of the step budget a wrap-up hint is appended to the latest tool result (merge parallel operations, stop divergent exploration); at 85% a delivery hint (stop exploring, answer from what you already have). Unlimited budgets use absolute step thresholds (20/40) and never hard-stop. Reminders are appended to the newest tool result instead of rewriting the system-prompt prefix (any prefix change invalidates the entire session's prefix cache); each tier fires once, and the final in-budget round is left alone.
- **Compression signposts**: every lossy-compression artifact (full summary / deterministic skeleton / shelving stub) carries a recall pointer, stating which kinds of information (exact numbers, file paths, IDs) may have been distorted and how to recover them (re-run the tool or `evidence_read`); stubs without an archive honestly state "original unrecoverable". Summaries no longer look omniscient.
- **Structured experience entries**: skill-revision and new-skill proposals carry a four-field experience entry (applies-when / lesson / run evidence / confidence), a reviewer can judge "what situation, what change, on what grounds" without reading the full draft; fields are sanitized (confidence clamped, lengths capped), legacy proposals remain compatible.
- **Memory usage tracking**: `memory_read` / `memory_search` hits are recorded (count / last used / idle days); a memory read during a run that ends failed gets one "possibly misleading" mark (weak attribution, recorded, never auto-disposed). The Settings page memory list shows badges: used N times / possibly misleading (≥2) / idle ≥30 days, disposal always stays with the user.
- **Offline memory audit**: one click in Settings checks each memory entry against the search projection of historical runs (FTS5), an LLM rules consistent / contradictory / unverifiable (missing evidence is NOT contradiction, preventing false positives); contradictions produce rewrite proposals in the proposal queue (at most one pending per file) with verbatim evidence quotes for human review; accepting backs up the original to `.history/` before rewriting.
- **Recovery note**: runs that resume with history (Time-Travel fork / session continuation) and have a workspace bound get a system note injected after the goal, history is a snapshot, not the present: verify the current real state before any externally-visible side effect (writing files, sending messages, creating issues/PRs), and never blindly repeat an action that may already have been applied; the note persists in checkpoints.

**30. Runtime input & ask-back**
Three complementary channels turn "wait until it finishes" into bidirectional collaboration:

- **Pause / continue / revise & interim results**: a run can be paused while it executes (what was already output is kept); after it ends, "Continue" resumes from the last saved checkpoint and the output so far; "Revise" stops the original run and carries the valid progress into a new version (the original conversation is kept; files already written and external actions are not undone); "Interim results" has the model report the stage conclusions verified so far at the next step, then continue automatically. The task center lists chats, workflows and scheduled/triggered tasks together; paused runs show as "paused".
- **Runtime follow-ups**: sending while a run executes no longer silently starts a second parallel run, a choice bar lets the user decide: **Inject now** (the message enters that run's injection inbox and is delivered at the next step boundary through the same gate as teammate messages, never lost, never interrupting the current step, zero prefix-cache invalidation; if the follow-up changes direction significantly, the injection carries a "rewrite your todo list first" hint and the UI shows the re-plan live) or **Queue** (auto-sent as the next continuation turn after terminal state; a queued message keeps its own session, run and attachments, so after a session switch it still goes to the original session and workspace once that run ends). Fully event-logged (`run.user_input_received/injected`).
- **Ask-back (ask_user tool)**: the model proactively asks the user at high-impact decision points where guessing is expensive, multiple choice + recommended marker + free-text pseudo-option, multiple questions coexist with switching. Designed as a **tool, not a skill** (tool definitions are present on every request, no "should have asked but never invoked the skill" miss); shares the approval lifecycle (suspend waiting_human → human answers → resume). Limits: ≤3 questions per task (asking can't become an escape hatch), evaluation/automation sessions and scheduled/triggered runs never block (proceed with a stated best-guess assumption), user-configurable wait timeout (default: wait indefinitely); the "don't ask what you can look up yourself" discipline lives in the tool description (verified live: when long-term memory already held the preference, the model declined to ask and explained why). Q&A lands in checkpoints as tool results: fork from before the question to re-run with a different answer (fromSeq=0 origin replay supported when the question was the first step).

**31. Content-addressed checkpoint storage & database compaction**
Checkpoints previously stored a full message snapshot every step with 90%+ overlap between adjacent steps, per-run storage was O(steps²), and a measured 2.1GB database was 93% checkpoints. Messages are now stored once per run by content hash in `checkpoint_messages` (cascade-deleted with the run) while checkpoints keep only reference lists (O(n²)→O(n)); legacy inline format remains readable. `coral compact` performs legacy migration + orphan cleanup (including full-text-index/evidence-directory cascade fixes) + VACUUM in one command, measured 2089.3MB → 222.6MB (−89.3%).

**32. Delivery verification (acceptance checklist, independent checker, one permanent check per caught mistake)**
Turns "done" from a claim into an auditable delivery with a level, proof, and accumulating standards:

- **Criteria before work**: workspace tasks generate an acceptance checklist at start (3-7 binary pass/fail lines; a qualifying line = a third party who never saw the work can judge it in 30 seconds) from the task goal + the workspace's accumulated CHECKS.md. Generation input is strictly limited to the goal and accumulated checks, **never the work product or execution trail**, so the checklist cannot be reverse-tailored to the product; substantive ambiguities found during generation (readings that would materially change the deliverable) are handed to the model through a runtime note, clarify those via ask_user before work begins, take conventional defaults for the rest; unattended runs get no such note
- **Verification gate**: before the final answer ships, an independent checker judges each line, **default deny** (lines missing a verdict are counted as failed), failures must cite evidence; lines that cannot be verified (e.g. require opening an external link) are honestly marked "unverifiable" rather than guessed PASS; at most 2 pushback rounds, the 3rd forces passage with a warning (the gate guards against letting bad work slip, not against delivery, the human rules last). The checker can read small text artifact contents (whitelisted extensions, ≤8KB), **artifact content overrides the maker's own claims**; files produced by the run itself are read first (tracked by artifact events, path-checked before reading); PASS verdicts must cite evidence too; all accumulated workspace checks are enforced, long lists in batches; an empty checklist is not graded as the top level
- **Verification levels**: the completion event carries the verdict (L4 all-pass with evidence / L3 all-pass with some unverifiable / L2 has failures); the chat verdict card shows the level badge and per-line results, with one-click **"promote to permanent check"** on failed lines
- **One permanent check per caught mistake**: promoted lines are appended to the workspace CHECKS.md (dated) and auto-loaded at the start of similar tasks, the checklist grows itself through use (promotion is human-gated, never auto-written)
- Limits: evaluation/automation sessions skip verification entirely; a settings toggle disables it; a checker crash never blocks delivery (fail-open, verification is an enhancement, not a dependency)

**33. Memory retrieval upgrade (recency and entity index)**
- **Recency weighting**: results ranked by a hybrid score: files scanned newest-first plus a boost for the tail "recent section" of each file (append-style filing keeps the newest entries last), so "what's the current state" returns the newest entry instead of the oldest namesake
- **Entity index**: after memory_write, an LLM extracts key proper nouns from the note (people/projects/tools/domains, ≤10 per file) into a sidecar index; at retrieval, lines hitting known entities get boosted, **scattered records of the same entity are threaded together**. Settings provide a toggle + auto-activation threshold (default 8 files, cost accrues per write immediately while benefit arrives with library scale; the threshold aligns the two) + a backfill button (one-shot indexing when enabled mid-library); while the index is active the memory consolidation threshold auto-relaxes, retrieval capability decides how large the library should be
- Honest trade-off: the planned statistical "specificity boost" cannot change ranking under AND-per-line matching (every matched line contains all query terms → every term's file spread is identical), so it was removed with the reasoning documented in comments and a regression test

**34. Runtime reliability & execution boundaries**
Deterministic, model-independent guarantees around a model-driven loop, each with a failing test first and an independent repro script:

- **Loop discipline**: the same call repeated 5 times in a row gets a notice, 15 consecutive (or 30 cumulative) force a wrap-up; answers cut off by the output limit continue from the break point; the inbox is drained once more before a run ends, so a runtime follow-up is never dropped; the cancel signal is re-checked before every tool call
- **State lifecycle**: after a restart, in-flight runs are marked interrupted and their dangling questions / approvals cleared; background teammates end with the main loop and their tokens count toward the run; cancelled runs are accounted too
- **Unattended runs**: scheduled / triggered runs never ask or wait: `ask_user` returns "user unavailable" and approval-required operations settle immediately instead of hanging
- **Memory write-back**: distillation applies a line-level full-preserve merge to existing files (dropped lines → original untouched, only new lines appended), backs up before overwriting, and keeps the trust marker; evaluation sessions skip distillation
- **Execution boundaries**: model-written code runs inside a restricted interpreter (audit hooks intercept file / process / network actions, self-checked before every run, refusing to run if enforcement fails); skill manifests declare `accepts_code` / `sandboxed`; `/ws/events` validates its origin before the handshake

**35. Readable pages & visible waiting**
An efficiency and experience pass driven by real run data:

- **Readable pages**: `http_fetch` converts HTML to readable content by default, title, visible text in reading order, tables (header separator, rowspan / colspan expanded to every cell), links with context (hint text; external / link-list / site-menu flags), images, meta and structured data; navigation link lists are folded out of the text (the links stay), page scripts are not executed, and the declared character set is honored (GBK / Big5 pages no longer turn into mojibake). Links come as one list: content links first, site-menu links last; link-heavy pages (directories, listings) get a larger link budget, and whatever still does not fit is stored with the full page as an evidence record with a resume position. Long pages keep their beginning inline plus a heading outline (`sections`); pass `focus` to also get the passages most relevant to it (`excerpts`)
- **Evidence search**: besides paging, `evidence_read` reads one field by `path`, searches by `query` (returning match positions with context) and shows a structure `outline`, finding one line in a large archive becomes one or two calls instead of sequential paging
- **Fetch resilience**: transient connection errors are retried inside the tool (one failed fetch is a whole model round trip); failure messages carry the underlying error code and the recent network state; "network unavailable" is declared only after many consecutive failures across several hosts, a probe is allowed after a cool-down, and only if the model keeps fetching does the run wrap up from what it has (`end_reason=network_down`, resumable)
- **Visible waiting**: the chat page shows "Thinking · Ns" and streams the model's reasoning live (broadcast only, never persisted); "Interim results" is one click away while a run is in progress; answers with many failed fetches carry a note; failures are summarized in plain words (usage quota / API key / interrupted / timeout / network)
- **Spawn quota**: `agent_spawn` and `team_spawn` share one configurable limit (Settings → "Sub-agent spawn limit"), the quota is stated in the tool descriptions, and a rejection says what to do next; set it to 0 to remove the spawn tools entirely
- **Controlled comparison (20 retrieval questions)**: drawn from the same text-only pool as the official benchmark (GAIA validation set), in fresh environments with no memory advantage, with identical prompts, scoring and a pre-registered decision rule — v2.8.0 answered 13/20 vs v2.7.1's 9/20, with all 4 questions that differed going to the new version (exact McNemar p = 0.125: a positive signal, insufficient sample size to conclude); timeouts fell from 7 to 3 and median tokens per question dropped ~20% (900k → 720k); total spend fell from 73.1M to 31.4M tokens — the largest single driver is one question where the old version, reading 1.3M characters of raw source, burned 47.6M tokens in repeated re-reads before timing out, while the new version read the extracted content and answered in 4.5M — the exact failure mode this change targets. Six questions were re-run per protocol after a network outage mid-experiment; the last question switched to another model due to quota (both arms together; it was wrong on both, so it does not affect the paired comparison). **Not directly comparable with the official 85-question score**. Per-question records (task id, each arm's correctness and completion status, steps, time and tokens) are in [docs/GAIA.md](./docs/GAIA.md), without question text or gold answers

**36. Self-request guard & outbound destination check**
The local admin API has no accounts and relies on listening on `127.0.0.1`, and the agent's own web tools (`http_fetch`, page-reading skills that take a URL) send requests from that same machine. Two deterministic layers keep them apart: ① **Self-stamp**: every request the runtime sends carries a per-process random header (the model cannot override it), and the server refuses stamped write requests; the guard sits at the application layer, so new write endpoints are protected automatically. ② **Destination check**: web tools refuse loopback, private-network, link-local and cloud-metadata addresses by default and every redirect hop is checked; URL arguments of script skills are checked before execution, and on a hit the script process is never started; when the page-reading skill follows redirects, every hop that changes host is checked inside the script as well. To reach a local service, allowlist the host or flip the master switch in Settings → "Network access"; a refusal tells the model what to do. Skill scripts that make their own requests read the same proxy setting as `http_fetch`, so sites that need a proxy are reachable from skills too (the search skill excepted: in a real comparison its results got worse through the proxy, so it connects directly). The memory write endpoint cannot raise a memory's trust level, a body claiming "reviewed" is ignored; only the human review action can.

**37. Visible rate limits, estimated cost, no old program on a new database**
When the model service rate-limits a request (HTTP 429), the recovery time the server announces is read, and every retry, the model SDK's own ones and the runtime's, is recorded in the task events (`loop.rate_limited`); while waiting, the chat page says when the server claims it recovers, and the same sentence is appended to the error once retries run out. The retry cadence itself is unchanged. A model configuration can carry prices (USD per million tokens: input, cache hit, output); when a task finishes, its **estimated cost** is computed from the run's usage and shown on the chat page and the task page, with no prices set it says "no pricing set" rather than reporting 0. Once a database has been upgraded by a newer version, an older version refuses to start on it (the same check appears in `coral doctor`) unless `CORAL_ALLOW_NEWER_DB=1` is set explicitly.

**38. Second batch: data-directory check, inputs on record, secret scan on import, a few traces for learning and memory**
When the service is started from outside the repository with no explicit `DATABASE_PATH` and no existing database file, it refuses to start and lists three ways to be explicit (`CORAL_ALLOW_NEW_CWD_DATA=1` lets it through); `coral doctor` and the launcher resolve the data directory the same way, and the startup log prints the directory actually in use. Messages you add while a task is running are written to the task's events (with an id and the text; `CORAL_PERSIST_USER_INPUT=false` keeps only the length), delivery is acknowledged, and when a task is interrupted or the service restarts, the ones that were accepted but never delivered are listed, with a one-click way to put them back in the input box. Importing a skill scans file names and contents for secret shapes (the same rules the public-content check uses); a hit is rejected with the file, line and category, and only `--allow-secrets` lets it through. Triggers that continue the same conversation never overlap: if a run is already active in that conversation the tick is skipped and recorded; the trigger form offers three targets (a new conversation each time / continue an existing one / keep its own conversation line). Learning and memory: when the post-run review looked at a run and decided not to change anything, an event says so, telling "nothing to learn" apart from "evidence does not support a change"; accepting a proposal can carry a reason, stored together with the version it produced (version + manifest hash) and visible in the version history; an experience entry carries the fingerprint of the skill version it was written against and is marked out of date once the skill changes; superseded statements in a memory file get a `<!-- superseded: … -->` line: still searchable but ranked below current statements, ignored by the audit and the lossy-rewrite guard, and kept this way when an accepted rewrite retires old statements. UI: the "Recent chats" list on the left lets you pin or put away a conversation on hover, with a filter button to set how long an idle conversation takes to collapse, and versions of the same question grouped together; a "Waiting for you" block at the top of the dashboard (under More tools) collects pending approvals, questions, proposals and trigger failures; approval cards take line notes on the diff, merged into one line-numbered feedback when you reject; the execution timeline offers "View full text" for large results kept in the evidence store. The health endpoint reports the process id, start time and build commit, and the Settings page shows which build is running. The glyph-by-glyph reveal of an answer follows how fast the text actually arrives (a batch of new text, however large, is revealed within 300 ms and the queue never builds up), so long answers no longer show a finished layout with the text still trickling in.

**39. Third batch: usage breakdown, unknown outcomes reported as such, interrupt & add, mid-task model switch, and more**
The end-of-run usage event carries a split (main loop / sub-agents / teammates) that sums to the total; cancelled runs record usage too. Sequence numbers for a run's events come from one allocator, with a unique constraint in the database as well. A tool call that was sent but never came back (cancelled / interrupted / process gone mid-call) is reported as "outcome unknown": with whether it is safe to redo and whether its process can be proven to have exited; resumes tell the model about each one, and the UI stops spinning on it. Dispatches carry an ID and settle exactly once; three consecutive failures on the same goal stop further dispatches. While a task runs you can "interrupt & add": abort the step in progress, keep the task alive, and feed the addition into the next request, or switch the model mid-task (effective from the next step boundary, with a budgeted handoff digest for the new model). Mid-task additions stay in the conversation as a persistent bubble whose delivery state follows the receipts. Retired routes answer 410 with what replaced them and what to do next; webhooks can require an HMAC signature, and echo suppression is opt-in per hook (off by default). Question and approval events carry a plain-text fallback for consumers without a card UI. Error codes have a single registry (70 codes, each with an area and a default retryability), exported to the SDK. The web bundle has a size budget (gzipped entry / largest chunk / total JS) that CI checks after the build. Memory merges run a dry run first (length / budget / coverage) before writing; eval result rows carry a config fingerprint and the report appends its own warnings; there is also a compression bench scored by the worst position and an opt-in live tier (`npm run test:live`, skipped without credentials, never in CI). Under "Model & answer options" beneath the composer you can pick the answer mode, Detailed (the default) or Quick: quick mode asks the model for a concise answer from what it already knows, no delegation, no files, a hard step cap, for when you only want a first orientation; the run carries a “Quick answer” badge.

**40. Fourth batch: skills on demand, idempotent run starts, file delivery, follow-ups and review**
By default the model only receives the definitions of a few skills, the common ones, those named in the request and a handful matched to it, and expands the rest through `load_skills` when needed (calling, permissions and alias correction are unaffected), so the tool definitions sent with every request are much smaller. A run start may carry an `Idempotency-Key`: retrying with the same key returns the original run; the same key with different content returns 409. A text file the user explicitly asked for is extracted from the reply as an attachment when no writable workspace is bound; when a write is declined or a file is not delivered, the run records that as its end reason. An approval only covers the exact file that was reviewed (it lapses if the file or workspace changes meanwhile); a call that an external guard escalated to human review is never auto-approved; "always allow" only holds within the same conversation. "Follow" in the sidebar gathers what needs you, what is running and what can be resumed; `Ctrl+K` finds tasks and tools; below a reply you can "Save as skill" or set up "Repeat" (daily / weekly, each run in a new conversation without the original attachments or temporary grants). Downloads carry `nosniff`, and SVG files are always served as attachments.

---

## Feature Scope

Open the Chat page, describe a goal in one sentence, and the agent works autonomously:

- **Word documents**: upload `.docx`, read content, summarize key points, generate new documents (built-in OOXML read/write)
- **Local file I/O**: bind a workspace folder, then list/read/write files, writes show a diff approval card first (three permission tiers: read-only / ask / auto; a global switch in Settings, off by default, can skip the "ask" approvals)
- **Command execution**: optional shell tool (every execution requires approval)
- **Web access**: fetch any URL and read its main content; blocked pages automatically walk a recovery ladder (archived copies → same-site API → alternate sources)
- **Runtime reliability**: stall breaker (15 consecutive / 30 cumulative identical calls force a wrap-up), truncation continuation, the keep-going rule (a final answer that lists unfinished items while ≥15% of the budget remains is sent back to finish them), end-of-run drain (terminal paths never drop a runtime follow-up), startup reconciliation (in-flight runs plus dangling questions/approvals closed out), scheduled/triggered runs that never ask or wait for approval; model-written code runs inside a restricted interpreter (code-exec)
- **Multi-agent teams**: `team_spawn` background named teammates in parallel, step-boundary messaging, shared task board (acyclic DAG + optimistic locking), `team_wait` harvesting, team-token watchdog prevents runaway
- **Full-text session history**: `session_search` full-text search across all past conversations, "that plan we discussed" hits the original trail and final answer
- **Automatic improvement suggestions**: post-run distillation drafts skill revisions from failures, new skills from complex tasks, profile additions from conversations, all human-reviewed; version history + diff + one-click rollback; revisions, import-overwrites, accepted proposals and rollbacks may never drop a manifest's effect declarations (a revision that drops them does not land)
- **Long-term memory**: four-layer governance (admission gate → auto-filing → consolidation → automation isolation) keeps the library small and valuable; memory is plain editable Markdown
- **Scheduled tasks**: cron / interval / webhook triggers; with a session ID, recurring tasks land on the same conversation line forming a continuous record
- **More tools** includes the dashboard, tasks, approvals, skills, skill builder, workflows, connectors, hooks and time travel; "Follow" sits in the sidebar for what needs you, what is running and what can be resumed later. Press `Ctrl+K` or `⌘K` to find a task or tool. Press Enter to open the matching turn or workflow run.
- **Attachments**: reference files of the current workspace with `@` when starting a run; the run record keeps the list of referenced files
- **Skills** include 42 bundled skills. Type `/` to find one by purpose or ID, then edit the request before sending. You can also create a skill in chat or install one from npm or Git with `coral install`.
- **SDK embedding**: `@coral/sdk` `runAgent()` runs the kernel loop without a server; `createRuntime()` brings full persistence
- **Interface language**. Choose English or Chinese in **Settings → Appearance & language**. The browser remembers your choice.

See [USE.md](./USE.md) for the full usage guide and task examples.

---

## Quick Start

**Option 1: single command (recommended)**: integrated build artifacts, self-check, then start:

```bash
npm install && npm run build && npm start   # coral CLI: self-check (port/db/model) → http://127.0.0.1:3001
```

**Option 2: development mode** (split front/back with hot reload):

```bash
npm install
cp .env.example .env   # fill in an API key (any OpenAI-compatible endpoint)
npm run dev            # backend 3001 + frontend 5173
```

| Service | Address |
|------|------|
| Web UI (Chat / Skills / Tasks / Settings) | http://localhost:5173 |
| Backend API | http://localhost:3001/api/health |

Verified against DeepSeek and DashScope; any OpenAI-compatible endpoint (OpenRouter / Ollama / …) works out of the box.

### Configuration: which copy wins

The same setting can live in more than one place. The table gives the priority: once a higher-priority copy is set, the lower ones stop mattering:

| Setting | Priority (high → low) | When nothing is set |
|---|---|---|
| Model (base URL / API key / model name) | The currently active entry in Settings → Model configuration (stored in the database). `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` in `.env` are only used to generate the first entry when none exists; after that the settings page is the source of truth | The default base URL and model name from the code; the API key has to be supplied |
| Run budget (step / token caps) | Per-request parameter when starting a task > Settings → Execution & network → run budget (`data/run-budget.json`, applies to new tasks immediately) > `RUN_MAX_STEPS` / `RUN_MAX_TOKENS` in `.env` | Code default: 200 steps / 10M tokens; 0 means no cap |
| Web access (whether local and private addresses may be reached, per-host allow-list) | Settings → Execution & network → web access only (`data/http-fetch-policy.json`) | Local and private addresses are not accessed |
| Whether workspace file writes need approval | Each workspace's own tier (read-only / ask / auto); when the global switch "Allow workspace file writes and edits automatically" is on under Settings → Workspaces, built-in file-writing tools are auto-approved in workspaces that would otherwise ask | Switch off; ask workspaces still ask |
| Proxy | Environment variables only: `CORAL_HTTP_PROXY` > `HTTPS_PROXY` > `HTTP_PROXY` | Direct connection |
| Database / memory / skills directories | `.env` only: `DATABASE_PATH` / `MEMORY_DIR` / `SKILLS_DIR` (relative paths resolve against the project root) | `data/`, `data/memory/`, `skills/` under the project |
| Port and listen address | `.env` only: `PORT` / `HOST` | `127.0.0.1:3001` |
| Whether `shell_run` is available | `.env` only: `SHELL_TOOL_ENABLED` | Off; once on, every execution still needs approval |
| Demo mode (no real model) | Either the `--demo` start-up flag or `CORAL_DEMO_MODE=true` in `.env` | Off |

`.env.example` is a template: no need to fill in every line; anything left out follows the "when nothing is set" column.

---

## Architecture Overview

```
┌──────────────────────────────────────────────────────────────────────┐
│  Web UI                                                               │
│  Chat (agent sessions: todo list / tool cards / diff approvals /      │
│  artifact preview) Skills (list/edit/import/conversational creation) │
│  Tasks (task center / DAG) Settings (model/workspace/memory/budget)   │
└──────────────────────────────┬───────────────────────────────────────┘
                               │ REST + WS + SSE
┌──────────────────────────────▼───────────────────────────────────────┐
│  RunEngine (free-mode entry: budget / cancellation / event sourcing)  │
│  ┌─────────────────────────────────────────────────────────────────┐ │
│  │  Agent Loop (ReAct main loop)                                   │ │
│  │  compression check → LLM → tool exec (read rule→guards→approval)│ │
│  │  → budget → checkpoint                                          │ │
│  │  ├─ todo safeguards (on demand / skip reminder / closeout)      │ │
│  │  ├─ fake-final guards (empty answer / pending todos / rhetoric /│ │
│  │  │  keep-going rule)                                             │ │
│  │  ├─ sub-agents + team (background mates / step-boundary msg /   │ │
│  │  │  task board / watchdog)                                       │ │
│  │  ├─ context management (clip + shelve + summarize + cooldown)   │ │
│  │  └─ post-run distillation (skill revision / new skill / profile  │ │
│  │     proposals → human review → hot reload)                       │ │
│  └───────────────────────────┬─────────────────────────────────────┘ │
│                              │ unified Tool interface                 │
│  ┌───────────────────────────▼─────────────────────────────────────┐ │
│  │  Tool Registry: 31 built-in tools (fs / docx / http / shell /   │ │
│  │  memory / team / session_search / evidence …)│ Skills (42)│ MCP  │ │
│  └───────────────────────────┬─────────────────────────────────────┘ │
│  providers: OpenAI-compatible (DashScope/DeepSeek/OpenRouter/Ollama…)│
│            + degraded-call normalization + name correction + stream  │
│              withholding                                              │
└──────────────────────────────┬───────────────────────────────────────┘
                               │
   SQLite (single file, WAL): runs / events / checkpoints / llm_profiles / …
   Event sourcing: per-step checkpoints + full event log, streamed over
   WS/SSE, replayable and exportable
```

---

## Tech Stack

| Layer | Technology |
|---|------|
| Frontend | React 19 + Vite 6 + Tailwind 3 + React-Flow + Lucide + Web Speech API (voice input) |
| Backend | Node.js ≥ 20 + Fastify 5 + TypeScript 5 (strict) + ESM |
| LLM | openai SDK (any compatible endpoint: DashScope / DeepSeek / OpenRouter / Ollama…), retry-classified transport |
| Persistence | SQLite (better-sqlite3, WAL mode, versioned schema migrations) |
| Skills | YAML frontmatter (gray-matter) + chokidar hot reload |
| Progress protocol | in-house `[CORAL_PROGRESS]` single-line stderr JSON protocol (Python + Node SDKs, see [docs/AUTHORING_PROGRESS.md](./docs/AUTHORING_PROGRESS.md)) |
| Quality | Vitest (1893 cases + 355 web) + GitHub Actions (ubuntu / windows / macos × Node 22, plus ubuntu × Node 20; plus a job that starts the real server for a smoke test) + docs reconcile & public-content check |

---

## Tests & Benchmarks

- **Tests** cover the kernel loop, its checks, context management, persistence, MCP, skill execution and team collaboration. The local Vitest run passed 1893 cases (server) + 355 (web) and 4 progress protocol tests. See the [verification record](./docs/VERIFICATION.md).
- **Reconcile & hygiene**: a dedicated CI step, `npx tsx scripts/reconcile.mts`, checks version numbers, the built-in tool list, the skill count, the test counts, the module dependency direction and the zh/en document structure against the source, and scans the files that would be committed (secret shapes, private local paths, words that must not appear, paths that must not be committed). Tests keep the zh/en UI dictionaries aligned in keys and placeholders. Working rules for contributors and agents live in [AGENTS.md](./AGENTS.md); the contributing flow and the pre-commit checklist are in [CONTRIBUTING.md](./CONTRIBUTING.md).
- **Real-entry smoke test**: a separate CI job starts the real built server in demo mode (temporary data directory, no real model, no quota) and walks the first-run path, home page and assets, creating a workspace, running a task, the event sequence, the write-request guard. It is the only step that catches "all unit tests green, yet the server does not come up". Script: `node scripts/smoke.mjs`.
- **GAIA benchmark**: [docs/GAIA.md](./docs/GAIA.md) — official GAIA benchmark validation split, **87.1%** (85 questions, all counted in the denominator with timeouts as incorrect; deterministic exact match). L1 90.2% / L2 96.2% / L3 66.7%. Per-question verdicts (task id / level / completion status / correct or not) are published with the report; question text, model predictions and gold answers are not published.
- **Performance**: [docs/BENCHMARK.md](./docs/BENCHMARK.md): context-compression gains (1.2MB history → 169KB, −86%), SQLite WAL and JSONL persistence throughput. Script: `npx tsx scripts/benchmark.mts`.

---

## Starting and retrying a run

For retries, pass an `Idempotency-Key` header to `POST /api/runs`. Reuse the same key and payload when the response is lost. While the run exists, CORAL returns its ID and status with HTTP 200. Using that key with a different payload returns HTTP 409. Use a new key for an intentional rerun.

## Model Routing

`POST /api/runs` accepts a `modelProfileId`: each run can independently select an LLM profile, for scenarios like "light model for simple tasks, strong model for hard ones". Routing applies at run level and never touches the global active configuration.

Every profile can also carry two optional **self-hosted / private endpoint** settings (entered under Settings → LLM Profiles, stored per profile):

- **Endpoint CA certificate** (PEM): private deployments usually use self-signed certificates. Only this one certificate is trusted on top of the usual checks, and hostname verification stays on, there is no "skip verification" switch. An invalid certificate is rejected when the profile is saved.
- **Reasoning level / thinking budget**: sent with every request as top-level body fields (`reasoning_effort` / `reasoning_budget_tokens`). Empty means "not sent, use the server default"; with reasoning turned off no budget is sent. They are plain request fields: whether the endpoint understands them is up to the endpoint.

Startup, save, activate, delete and per-run routing all rebuild the model client through one entry point, so neither setting can be dropped at one of them.

---

## Personalization

Six "learns as you use it" dimensions, **all OFF by default**, toggled individually in Settings:

| Dimension | Capability |
|---|---|
| Dynamic interest tags | Extracts interest areas from your questions; answers relate to them where apt |
| Adaptive interaction style | Learns preferences (length/format/tone) from your corrections; adjusts next time |
| Work-rhythm awareness | Records active hours; adapts response strategy by time of day |
| Cross-session knowledge graph | Links concepts discussed across different conversations |
| Proactive suggestions | Suggests next steps based on current context and historical interests |
| Implicit preference inference | Infers preferences from rejections/corrections, no manual setup |

Data stays local (`data/personalization/`); one-click wipe.

---

## Built-in Tools (31)

| Tool | Description | Permission |
|------|------|------|
| `load_skills` | Load selected skill definitions or expand the whole catalog. Each skill retains its permission checks. | auto |
| `todo_write` | Visible task checklist (full-replace, live UI updates) | auto |
| `ask_user` | Ask the user a structured question (choice + recommended option + free text; ≤3 per task; evaluation / automation sessions never block and proceed on a stated assumption) | auto |
| `file_read` | Read documents as Markdown: Word / Excel (one table per sheet, hidden sheets included; row and column limits and the first row are adjustable) / PowerPoint (one section per slide with notes) / zip archives (list entries; a member that is itself Word / Excel / PowerPoint / PDF is parsed in place, and a zipped Office file can be opened one level deeper for a raw part) / PDF (text layer per page; the parser ships with the repository; scanned and encrypted files are reported as such; pages without a text layer are attached as images) / legacy .xls / .doc / .ppt read directly with standard-library parsers (no office software needed; .doc / .ppt are a simplified read and office software is used only when that fails) / plain text and CSV (GBK, UTF-16 and other encodings detected). Images are attached to the model; if the endpoint rejects images the task continues with text only. | auto (read-only) |
| `fs_list` / `fs_read` / `fs_search` | List dir / read text / keyword search (binaries are recognised by their file signature and named in the note; GBK and BOM-prefixed text is converted) | auto (read-only) |
| `fs_write` / `fs_edit` | Write file / exact-snippet edit (unified diff output, approval-gated; editing an existing file requires a prior read, enforced by the runtime; writing plain text under document extensions such as .docx / .xlsx / .pdf is refused with a pointer to the right tool) | per workspace tier |
| `docx_read` / `docx_write` | Word .docx read as Markdown (heading levels / lists / tables / comments / footnotes / header and footer); write .docx from Markdown with a style sheet, list numbering and page numbers in the footer (pure standard-library OOXML), with optional templates (default / report / official) and per-item style overrides (font, size, line spacing, first-line indent, margins, header, page numbers) | read auto / write per tier |
| `xlsx_write` | Write .xlsx from Markdown tables or JSON: several sheets; numbers, dates, percentages and formulas written as their types; styled, frozen header row (pure standard library) | per tier |
| `pptx_write` | Write .pptx from a Markdown outline: the first `#` heading is the cover, every following heading is a slide title; paragraphs, (nested) lists, quotes and code blocks become bullets, tables become slide tables, images use workspace-relative paths (pure standard-library OOXML) | per tier |
| `pdf_write` | Write PDF from Markdown: office software first (Word → PDF, richest layout), else PyMuPDF if installed, else a built-in standard-library layout (works on any machine, CJK font not embedded); `engine` forces one | per tier |
| `csv_write` | Write a .csv for spreadsheet users from a Markdown table or JSON: UTF-8 with BOM (Excel and WPS open it without garbled text), CRLF line endings, fields with commas / quotes / newlines quoted per RFC 4180; CSV meant for programs still uses `fs_write` | per tier |
| `http_fetch` | Fetch a URL (HTML becomes readable text / tables / links / meta; long pages come with a heading outline and focus excerpts; PDF is extracted page by page in memory; `raw` returns the source); loopback / private-network destinations are refused unless allowlisted in Settings, and every request carries the runtime's self-stamp | auto |
| `shell_run` | Run commands (sandboxed env whitelist + process-tree termination) | always approval |
| `memory_list` / `memory_read` / `memory_write` / `memory_search` | Long-term memory I/O (Markdown files; writes default create-only, overwrites need explicit `overwrite`) | auto |
| `memory_review` | Marks a memory as confirmed by the user: the equivalent of signing on the user's behalf, so every call requires human approval (never auto-approved in any workspace tier; unavailable in unattended / evaluation runs) | always approval (human) |
| `agent_spawn` | Spawn a sub-agent (own context / tool subset / depth ≤ 2 / unified security baseline) | auto |
| `team_spawn` / `team_send` / `team_tasks` / `team_wait` | Multi-agent team: background named teammates / step-boundary direct messages (sending to a finished teammate fails immediately) / shared task board (CAS + acyclic DAG) / final-answer harvesting | auto |
| `session_search` | Full-text search across all past runs (FTS5, CN/EN) | auto |
| `past_runs` | Retrieve past runs | auto |
| `evidence_read` | Fetch evidence records (immutable archive of oversized tool results; paging, field access and keyword search) | auto |
| `dual_review` | Dual independent review with disagreement arbitration | auto |

---

## Skill Ecosystem

### Built-in Skills (42)

#### Documents & Writing
| Skill | Mode | Description |
|-------|:--:|------|
| `summarize-document` | llm_only | Document summarization |
| `official-doc-writer` | llm_only | Official document text generation (notices, minutes, …) |
| `official-doc-expander` | hybrid | Expands outlines into GB/T 9704-2012-compliant official documents |
| `official-document-generator` | hybrid | Outline → AI-assisted expansion → official document .docx |
| `email-draft` | llm_only | Email drafting (formal/informal/business/thank-you/follow-up, subject lines included) |
| `meeting-notes` | llm_only | Meeting minutes (attendees / topics / decisions / action items) |

#### Data & Computation
| Skill | Mode | Description |
|-------|:--:|------|
| `data-transform` | llm_only | Data format conversion and structuring |
| `csv-insight` | script | Report column types, ranges and missing values (GBK and other encodings detected) in a separate Markdown file for each run |
| `code-exec` | script | Python inside a restricted interpreter (audit hooks intercept file/process/network actions, self-check before each run; standard-library compute modules) |
| `chart-maker` | llm_only | Data visualization (SVG bar/line/pie) |
| `excel-writer` | llm_only | Guidance for Excel output (how to lay out the input, which spellings become which types); the file itself is written with the built-in `xlsx_write` |

#### Search & Research
| Skill | Mode | Description |
|-------|:--:|------|
| `deep-research` | llm_only | Deep research: sub-question decomposition → multi-source retrieval → cross-verification → cited report |
| `research-discipline` | llm_only | Research discipline: API-first counting, historical verification, multi-source parameter identification, precision assurance methodology |
| `web-reader` | script | Web main-content extraction (zero-dependency readability) |
| `agent-reach` | llm_only | Multi-platform search & reading (13 platforms; needs the agent-reach CLI installed locally) |
| `web-search` | script | Web search (three-tier backends: Tavily / SearXNG / keyless fallback; batch queries, site restriction, fetching the top results' text) |
| `web-digest` | script | Web summary archiving |
| `api-finder` | llm_only | API-first strategy (quick-reference for PubChem/Wikipedia/GitHub APIs) |
| `archive-search` | llm_only | Archive retrieval (government documents / historical databases) |
| `blocked-page-recovery` | llm_only | Blocked-page recovery ladder (archived copies → same-site API → alternate sources; 403/paywall/WAF fallbacks) |
| `grounded-citations` | llm_only | Grounded citations: URL + verbatim snippet + confidence tier per key claim |
| `legal-search` | llm_only | Legal research (Chinese statutes / case law / judicial interpretations) |
| `pdf-reader` | llm_only | Guidance for reading PDFs (page ranges, encryption, scanned pages, multi-column layouts); the reading itself is done by the built-in `file_read` / `http_fetch` |
| `intel-collector` | llm_only | Intelligence collection: gather → distill → incremental archive |
| `arxiv-daily` | script | arXiv paper digest |
| `github-repo-report` | script | GitHub repository report |
| `information-filter` | script | Multi-source information filtering |

#### Decision & Quality
| Skill | Mode | Description |
|-------|:--:|------|
| `goal-blueprint` | llm_only | Blueprint planning: goal → self-contained execution plan (dependencies / parallel groups / adversarial review) |
| `council-review` | llm_only | Council review: four independent perspectives + disagreement arbitration + dissent archive |
| `decision-ledger` | llm_only | Decision ledger: append-only multi-round comparison + consistency checks + promotion threshold |
| `answer-check` | llm_only | Answer self-check (units / magnitude / format / common sense) |
| `systematic-debugging` | llm_only | Four-phase root-cause debugging (reproduce → hypothesize → minimal verify → fix with regression) |
| `prompt-doctor` | llm_only | Prompt review: five-dimension check and revision |

#### Domain & Efficiency
| Skill | Mode | Description |
|-------|:--:|------|
| `geo-calc` | llm_only | Geo computation (capital coordinates + Haversine distance) |
| `chem-db` | llm_only | Chemistry database lookup (PubChem API + EC/CAS distinction) |
| `site-sentinel` | llm_only | Site health check (eight-signal post-release smoke test) |
| `story-board` | llm_only | File-based project management: epic → story → sprint |
| `schedule-plan` | llm_only | Schedule planning (priority matrix + time-block allocation) |
| `weekly-review-planning` | llm_only | Weekly review and next-week planning (evidence from sessions/runs/memory; trigger-friendly) |
| `document-action-items` | llm_only | Document to action items (obligations/deadlines/tasks, each with verbatim citation) |
| `price-watch` | llm_only | Price watch (one-shot check or trigger-driven patrols with a running price log) |
| `skill-authoring` | llm_only | Skill authoring standard: dedup / naming / quality self-check |

### Creating Custom Skills

**Option 1: conversational UI**: describe the need on the "More tools → Skill Builder" page (or "Save as skill" under a finished reply); the AI asks clarifying questions, then generates (with Node script templates and a submission quality gate); saved to disk, hot-loaded instantly.

**Option 2: hand-write a SKILL.md**:

```markdown
---
name: my-skill
version: "1.0.0"
description: "My custom skill description"
domain: custom
capabilities: [my_capability]
input_schema:
  type: object
  required: [input_text]
  properties:
    input_text: { type: string }
output_schema:
  type: object
  properties:
    result: { type: string }
execution_mode: llm_only
status: stable
tags: [custom]
source: user
---

# My custom skill

You are a professional assistant. Complete the following task from user input...
```

Save to `skills/my-skill/SKILL.md` and it loads automatically. Full specification: [docs/SKILLS-STANDARD.md](./docs/SKILLS-STANDARD.md).

**Option 3: skill-package installation (`coral install`)**, use skills made by others directly.

The first two options both require the skill to be "at hand": describe it for the AI to generate, or write the SKILL.md yourself. Package distribution solves **reuse**: one skill or a group of skills is packaged as a standard npm package or hosted in a git repository, and anyone installs it into their skill library with one command:

```bash
coral install npm:some-skill-pack        # npm source: resolve exact version → isolated install → locate skills
coral install https://github.com/u/repo  # git source (GitHub tree subpaths supported)
coral install ./path/to/skill-dir        # local directory
```

- **Package convention**: multi-skill packages put each skill in a first-level `skills/` subdirectory; single-skill packages put `SKILL.md` at the package root; frontmatter is compatible with the common Agent Skills format (defaults map to `llm_only`).
- **Supply-chain safety**: npm sources install into a temporary directory with `--ignore-scripts`, install/preinstall scripts of external packages **never execute**; only SKILL.md and auxiliary files are migrated, never touching the host `node_modules`.
- **Conflict policy**: same-name skills are skipped by default; `--overwrite` replaces with the old version backed up into `skills/.history/`.
- Saved to disk means hot-loaded; equivalent API: `POST /api/skills/import` (source accepts the `npm:` prefix).

---

## SDK Embedding (`@coral/sdk`)

CORAL has two usage shapes. The **service shape**: run the HTTP service + Web UI, for human interaction. The **library shape**: `import` the kernel directly into your own Node program, for embedding the agent loop into scripts, CI pipelines, bots, or another application, without starting a service and speaking REST just to run one agent task, and without losing types.

Previously only the service shape existed; `packages/sdk` adds the library shape with two entry tiers by embedding depth:

**`runAgent(input)`: stateless single task**. You provide three things: a goal, model access (an OpenAI-compatible `chat` function, req → resp, hence not bound to any provider: gateway, local model, or test stub all work), and optionally tools. It executes the kernel ReAct loop directly with every safeguard active, read-before-edit, final-answer check, context compression, evidence records, but writes no database; when the task ends, it ends. Suited to "run an agent on demand inside my code":

```ts
import { runAgent, toolOk } from '@coral/sdk';

const result = await runAgent({
  goal: 'Summarize the changes under ./docs',
  chat: async req => myOpenAiCompatCall(req),   // your own model access
  tools: [myCustomTool],                          // toolOk({ data }, 'UI summary')
  onEvent: e => console.log(e.type),              // tool calls / check rejections / todos …
});
// result.status === 'completed'; result.finalContent is the final answer
```

**`createRuntime(opts)`: stateful runtime**. When a task needs continuity across executions, use this tier: it assembles the full engine (SQLite three-table persistence + filesystem skill registry), equivalent to embedding the server-side engine. Run records, event streams, checkpoints, and Time-Travel are all available; sharing the data directory with the Web UI, SDK-initiated runs can even be reviewed in the interface.

Design intent of the tiering: lightweight scenarios carry no persistence dependency (`runAgent` never touches SQLite); upgrade to `createRuntime` when continuity is needed, both tiers share the same tool protocol and check semantics.

---

## Core Capabilities in Depth

### Agentic Workspace (local file I/O)
- Multiple workspaces: named bindings to local folders, switch anytime, selection persisted
- The three permission levels are `readonly`, `ask` (the default, subject to the global file setting) and `auto`.
- Triple path guard: out-of-bounds / sibling-prefix / symlink escapes all intercepted
- File upload: upload files into the workspace from the Chat page; attachments shown with messages

### Long-term Memory (file-based)
- `memory/` directory + Markdown; the agent records autonomously (user preferences, project conventions, lessons learned)
- Auto-distillation and archiving after sessions (disableable); visual editing in Settings
- Trust tiers: files the agent creates default to `unreviewed`; marked `reviewed` after user confirmation (`memory_review` requires human approval); externally read content is source-marked and unreviewed
- Four-layer governance: admission gate (environment snapshots / conversation recaps rejected) → auto-filing (topic-matched merge) → auto-consolidation (>15 triggers full-preserve merge down to 5-12) → automation isolation (automated runs denied by default); manual multi-select merge in Settings

### Dual execution semantics (v1 DAG orchestration retained)
- DAG scheduling: goal → planning engine → concurrent multi-skill execution with short-circuiting
- Retry semantics: skill-granular retries; completed nodes never re-run
- Budget caps: step/token dual caps with graceful wrap-up on exhaustion; resumable from breakpoints

---

## Key API Endpoints

| Method | Path | Description |
|------|------|------|
| GET | `/api/health` · `/api/stats` · `/api/config` | Health / stats / config (keys masked) |
| POST | `/api/runs` | Start a run (goal + sessionId + workspaceId + budget; may carry `files` referencing workspace files, or `followUp` to continue / revise an existing run; an `Idempotency-Key` header lets a retried request get its original run back) |
| GET | `/api/runs/:id` · `/events` · `/stream` | Detail / event delta / SSE live stream |
| GET | `/api/runs/:id/export.md` · `/export.trajectory.jsonl` · `/artifacts` | Export run report / training trajectory (metadata + messages) / artifact list |
| POST | `/api/runs/:id/cancel` · `/input` · `/approvals/:aid` | Cancel / runtime follow-up & interim results / approval decision (scope=session supported; 409 if the file changed while under review) |
| GET/POST/PATCH/DELETE | `/api/workspaces` | Workspace management, file upload and preview |
| PUT | `/api/settings/file-approval` | Set the global file policy with the boolean `autoApproveFiles`. Read it with `GET /api/workspaces`. |
| GET | `/api/runs/:id/download` · `/api/workspaces/:id/raw?path=…&download=1` | Download a reply attachment or the current file in the original workspace. |
| GET/PUT/DELETE | `/api/skills/:name` · POST `/rollback` | Skill query / edit / delete (built-ins need double confirmation) / rollback (a revision that drops effect declarations does not land) |
| POST | `/api/skills/import` | Import Agent Skills (directory / git URL / npm:) |
| POST | `/api/skill-builder/sessions…` | Conversational skill creation |
| GET/PUT/DELETE | `/api/memory…` | Memory management (same source as Settings UI) |
| GET/PUT | `/api/settings/run-budget` | Run budget (token / step caps) |
| GET | `/api/habits` · POST `/api/habits/distill` | Habit learning (list / manual distill / promotion) |
| GET | `/api/system/gc` · POST `/api/system/gc` | Config self-cleanup (scan / itemized confirm-and-clean) |
| POST | `/api/prompt-optimize` | Prompt optimization |
| GET/POST | `/api/evolution/proposals…` | Evolution proposals (list / human decision: skill revisions · new skills · profile); `…/:id/explain`: the change explanation for a skill proposal (before accepting, read-only) |
| GET/POST | `/api/tasks` | Task center (chats / workflows / scheduled tasks in one list; `follow=true` is the Follow view, `q` searches titles); v1 DAG mode: plan → DAG → skill orchestration |
| WS | `/ws/events` | WebSocket global event stream |

---

## Project Structure

```
CORAL/
├── LICENSE · .env.example · README.md · README.en.md · USE.md · DEMO.md · DEMO.en.md
├── docs/                       ← public docs (skill standard / progress protocol / benchmarks / architecture history)
├── .github/workflows/ci.yml    ← CI: three platforms × Node 20/22
├── scripts/                    ← dev / start / benchmark scripts
├── packages/
│   ├── server/                 ← Fastify backend
│   │   └── src/
│   │       ├── kernel/         ← Agent Loop / RunEngine / context management / checks / evidence layer
│   │       ├── tools/          ← unified Tool abstraction + built-ins + permission derivation
│   │       ├── hooks/          ← external command guards (8 lifecycle events)
│   │       ├── providers/      ← LLM access (retry classification / degraded-call normalization)
│   │       ├── skill-runtime/  ← SKILL.md registry / parsing / importing / hot reload / progress protocol
│   │       ├── scheduler/      ← v1 DAG scheduler (cancel/timeout/retry semantics)
│   │       ├── planning/       ← v1 planning engine (goal → DAG)
│   │       ├── store/          ← SQLite + versioned migrations + repositories
│   │       ├── api/            ← REST routes
│   │       ├── event/          ← event bus (WS/SSE dual channel)
│   │       └── services/       ← LLM facade / config / memory / workspaces / habits / budget
│   ├── web/                    ← React frontend (chat sessions / DAG visualization / memory UI)
│   └── progress/               ← @coral/progress progress-protocol SDK (Node)
└── skills/                     ← skill directory (filesystem as registry, hot reload)
    └── _lib/                   ← progress-protocol helpers (Python + Node), the document helper with the bundled pypdf / xlrd (vendor/) + readability
```

## Security Boundary & Trust Model

CORAL is a **single-machine, single-user** runtime. This section answers three questions: how far the model can get through its web tools, what is equivalent to the local user's full privileges, and what it is not for.

**The model cannot reach the "change something" paths through its web tools**

- Every network request the runtime issues itself carries a **process-random self-stamp**; the local API rejects stamped write requests. The guard sits at the application layer: newly added write routes are protected automatically, and a test checks every one of them.
- Web tools do not reach loopback / private / link-local / cloud-metadata addresses by default, and every redirect hop is checked; to reach a local service, allow that host under Settings → Execution & network.
- The model cannot "confirm" on your behalf: marking a memory as "confirmed by the user" always needs the human, and the memory write API cannot raise a trust level.
- Editing or deleting a built-in skill needs a one-time token issued by the server (bound to the skill and the action, void after one use); the runtime cannot obtain one.
- A manifest's effect declarations (accepts code / sandboxed / brings external content) can only be kept when a skill is revised: manual edits, import-overwrites, accepted revision proposals and version rollbacks, whichever path drops one of these lines does not land, and says which line it was.
- When the search skill fetches result pages, the URLs come from the search engine rather than the model's input, the script carries the same destination check as the platform (loopback / private addresses are never fetched, every redirect hop is checked), and parity tests keep the two implementations aligned.
- Skill scripts that make their own requests (page reader, web digest, arXiv daily, repo report) read the same proxy setting as `http_fetch`, while loopback / private addresses always connect directly; the two that follow redirects (page reader, web digest) check every hop that changes host inside the script, hops to loopback / private addresses are not followed, at most 5 hops. Which scripts connect directly, and why, is watched by the outbound-exits tests; the search skill connects directly (in a real comparison its results got worse through the proxy).
- Before a skill proposal is accepted, the UI shows a change explanation computed by the platform (does the model-visible part change, risk checks, how to roll back), and accepting needs a confirm inside that explanation. The explanation is facts to help the judgment, not a verdict on whether the revision is good; the "why" is the model's own words and is not verified.

**Equivalent to the local user's full privileges**

- **The data directory** (including model API keys stored in plain text): whoever can read it can take the keys and change memories and skills. It is not defended, and it should not be shared.
- **`code-exec` and external MCP servers**: the former is a restricted interpreter (it limits importable modules and actions; it is not an OS-level container), the latter are local subprocesses whose boundary is defined by their own implementation.
- **The event channel and cross-origin requests**: the WebSocket origin is checked before the handshake, using the same allow-list as HTTP CORS.

**Not for**

- Multi-tenant or untrusted workloads: or anything after moving the listener to an untrusted network (the default is `127.0.0.1` only).
- Defending against "the person at the keyboard" or other programs of the same user: the local API has no accounts, and that is not its goal.

Tests keep the words and the code in agreement: every route is registered as read / write, every write route must reject stamped requests, every place that can send a request is registered, none may turn certificate verification off, and every write path that can replace an existing skill manifest is registered with how it keeps the effect declarations. What this release verified: and did not: is in [docs/VERIFICATION.md](./docs/VERIFICATION.md); how to report a security problem privately is in [SECURITY.md](./SECURITY.md); finer boundaries (the DNS window, limits behind a proxy, what the sandbox can and cannot do) are under Limitations below.

---

## Limitations

- **Single-user, single-process**: designed for personal local use; no multi-tenancy or concurrent task pools. ESTOP and approval memory are process-level semantics.
- **The local API has no accounts**: it relies on listening on `127.0.0.1`; other programs on the same machine run with the same privileges as the user and are out of scope (a token would not stop them), the guards target the one path that matters here, the model reaching the local API through its web tools. The destination check resolves names before the request, leaving a very short window before the actual connection; behind a proxy the proxy does the resolving, so the local check is best-effort, refusing writes to the app's own API does not depend on it. Do not expose the listener to an untrusted network.
- **Compression is lossy**: context shelving and summarization drop the body of old tool results (recoverable via evidence records); the deterministic fallback summary is lower quality than the LLM summary.
- **Review and adjudication share one LLM**: the semantic layer of independent review and self-evaluation runs on the same model, weaker independence than human review; the deterministic heuristic layer is unaffected.
- **These checks are heuristic**: the final-answer check's pattern library and the read-before-edit rules cannot cover every phrasing; both have forced-release plus warning to avoid blocking delivery.
- **MCP stdio execution boundary**: external MCP servers run as local subprocesses; their capability boundary is determined by their own implementations; the platform constrains via annotation mapping and approval tiers.
- **code-exec is interpreter-level isolation**: audit hooks intercept *actions*; it is not an OS-level container: it does not defend against someone versed in interpreter internals deliberately bypassing it; file existence remains probeable; there is no memory cap. Only standard-library compute modules are available inside the sandbox (third-party libraries such as numpy / pandas load restricted modules during their own import); the trusted root is the interpreter's own directory, on Linux with the system Python that is /usr or /usr/local, which sandboxed code can open read-only
- **Readable-page extraction is heuristic**: it keeps visible text in reading order, folds navigation link lists and does not run page scripts, pages that need script rendering yield no text (the tool result says so), and complex layouts are approximated; the link tiers (content / link lists / site menus) are heuristic too, so pages with very many links inline only part of them and the rest is looked up by keyword in the evidence record
- **Web tests are mostly pure logic**: the event window, run view, thinking detection and the chat page's follow-up flow are tested; other components are not: UI changes still rely on builds and live verification

---

## Authors

**[Qiyao404](https://github.com/Qiyao404)** · **[alstar501](https://github.com/alstar501)**, joint development

## License

[MIT](./LICENSE) © 2026 Qiyao404 & alstar501

Third-party Python libraries shipped with the repository (pypdf, typing_extensions, xlrd; BSD / PSF licenses) sit unmodified under `skills/_lib/vendor/`; sources, versions and licenses are listed in the `README.md` there.
