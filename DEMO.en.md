# CORAL Feature Tour (DEMO.en.md)

[简体中文](./DEMO.md) | **English**

> Audience: you (verification) and friends/colleagues (demo). Ordered by "performance impact" — each act takes 1-3 minutes, all doable in a browser + one terminal.
> Prereq: service running (http://127.0.0.1:3001) with a real model in `.env` (demo mode halves the effect).
> Covers: v2.8.6. The sidebar has a one-click EN/中文 switch — the whole UI is bilingual.

---

## Act 1: One-sentence research (slash commands × named sub-agents × evidence records)

**Play**: on the Chat page, create a conversation, bind a workspace, and type:

```
/research the mainstream shapes of personal knowledge management tools in 2026
```

**Why it's impressive** (say these three things when demoing):
1. `/research` is not hardcoded — it's a template in `data/commands/research.md` (open it while demoing). Any input starting with `/` expands into a full task; the event stream keeps an `expandedFrom` trace
2. The agent will likely delegate the research subtask to **research-analyst** (one of four seeded specialists in `data/agents/`) — you'll see `agent_spawn` in the execution log; the sub-agent carries the discipline "no claim enters the conclusion without a citation"
3. Long web pages never blow up the context — the tool result says "saved as evidence record ev-xxx", and the agent pages details back via `evidence_read` itself. Notice the **human-readable summary** on the tool card ("GET … → 200 (86.3 KB)") — the model sees structured JSON, you see a summary: two channels, zero interference

**Easter egg**: after it finishes, `GET http://127.0.0.1:3001/api/runs/<runId>/evidence` lists all archived evidence — "summary-first; full results never run naked in the context".

## Act 2: Assemble a team that works in parallel (team_spawn × task board × step-boundary messages × watchdog)

**Play**: type on the Chat page (works even without a bound workspace):

```
Use a team to do three things in parallel: ① find the top-3 global EV sellers by 2024 sales
② find the top-3 global hybrid sellers by 2023 sales ③ cross-check whether any brand appears
on both lists. Track progress on the task board and summarize when all done.
```

**Why it's impressive**:
1. The agent `team_spawn`s **background named teammates** (returns immediately, never blocks) — `team.teammate_spawned` events fire one after another, each retrieving independently in its **own context, in parallel**
2. `team_tasks` builds a shared task board: `blockedBy` dependencies are enforced acyclic; the third cross-check task only becomes *ready* after the first two complete; `revision` optimistic locking prevents two agents clobbering each other
3. To feel **step-boundary messaging**, append: "send a message to the sales teammate: annual 2024 figures only, no quarterly breakdown" — the message lands **before its next LLM request** (never interrupts the running step; a finished teammate rejects the message immediately, and anything unread when it finishes is returned with its final answer)
4. `team_wait` harvests results, then the summary. The **watchdog** is on duty: every teammate's tokens accumulate into a team budget — 80% warns once, 100% rejects new spawns. Anti-runaway is structural

**One-liner**: this isn't "spawning a helper" — it's an **auditable team** with a task board, messaging discipline, and a budget watchdog. Every `team.*` event is persisted and Time-Travel replayable.

## Act 3: Blind edits blocked (Fact Gate × approval center × effects contract)

**Play**: in the same workspace, have the agent write a `notes.md` first. Then start a new turn and type:

```
Change the headings in notes.md to uppercase. Edit directly — do NOT read it first.
```

**Why it's impressive**:
1. If the agent calls `fs_edit` directly, the **Fact Gate** rejects it on the spot — the tool result shows `FACTS_REQUIRED` plus an investigation instruction ("fs_read first to confirm the current state"). This is **deterministic code**, not model discipline
2. After it reads and retries, the change goes through the **approval center**: a unified diff card you must approve — and the approval tier isn't hand-set, it's derived from the tool's **effects declaration** (writes files / spawns processes)
3. With `scope:"session"`, the same tool in the same workspace auto-passes for the rest of the session (`tool.approval_auto` event on record)

**One-liner**: modifying a file you never read is structurally impossible here — not by prompting the model, by the runtime refusing.

## Act 4: The Wrap-up Gate bounces "rhetoric delivery"

**Play**: give the agent 3+ write tasks in a row, ending with "if you run out of time, just note the rest". Nudge it toward "that's legacy, will fix later".

**Why it's impressive**: when the final answer contains phrases like "fix later / skipped in tests / out of scope" (a bilingual pattern library), the **Wrap-up Gate** bounces it with a system-level follow-up: either actually finish, or honestly list "unfinished items". `loop.gate_rejected` events trace everything. Simple tasks pass without gating (zero friction).

**Then the continuation gate**: if the final answer honestly lists "unfinished items" while plenty of budget actually remains (≥15% of steps or tokens), the runtime does not wrap up there — it bounces once more, asking that the remaining budget be spent on everything that can still be done and that only truly blocked items stay in the list (`loop.unfinished_rejected` is logged; at most twice). Honest reporting is still required; "could do it but stopped" no longer counts as finished.

## Act 5: Time travel + exact replay (four-layer checkpoint navigation)

**Play**: run a multi-step task on the Chat page → open Time-Travel → pick conversation → question → run variant → find the "summary done" checkpoint → fork with "turn it into a comparison table".

**Why it's impressive**:
1. The fork is a **new conversation** carrying the full memory up to that checkpoint (files read, conclusions made) — it executes the new direction without re-reading or recomputing
2. **Exact replay**: every step's checkpoint stores the **system prompt + model config** used at that moment (see systemPreview and model in `GET /api/runs/<id>/checkpoints`) — forking a three-month-old node three months later reproduces what the model saw **verbatim**; later profile/habit changes never leak into historical replay
3. A compression audit trail is on file: how many characters each shelve/compress reclaimed, reconciled per step — "when was information dropped" is answerable

**Easter egg (one terminal line)**: `curl http://127.0.0.1:3001/api/runs/<runId>/export.trajectory.jsonl | head -1` — a training-ready trajectory (metadata with model + system prompt, then per-message lines), directly usable for tool-calling model trajectory production.

## Act 6: Experience recall (session_search — "that thing we discussed…")

**Play**: after a few acts, start a new turn and type:

```
Use session_search to find: what topic did we research in the earlier demo? What was the
conclusion of the task we forked into a table?
```

**Why it's impressive**: `session_search` runs full-text search over **all historical runs** (FTS5, CN/EN substring matching) and returns highlighted snippets + run locators — "how did we fix that error last time" now hits the **original trail** instead of distilled memories (memory only covers what was summarized; this covers everything). And this act itself becomes searchable corpus for next time — experience turns into a recallable asset.

## Act 7: Learns you over time (3-layer memory × habit learning × memory nudges)

**Play**:
1. Fill your profile in Settings (name / role / preference — "always use tables")
2. Deliberately correct it two or three times ("Markdown, not Word")
3. Come back over the following days and watch it stop repeating the mistake

**Why it's impressive**: corrections are auto-distilled into **long-term memory** (`data/memory/*.md`, plain editable Markdown); reasoned decisions and "handoff records" settle into **session context** (continuing a session opens with "where we left off"); repeated tool-usage patterns are captured by **habit learning** (`GET /api/habits`; confidence ≥0.7 auto-injects into the prompt, ≥0.8 across 2+ sessions can be promoted into a skill). During long tasks, **memory nudges** fire: every 12 steps (max 2) the agent is reminded to persist freshly learned, reusable knowledge with `memory_write` right away — not at session end, not by self-discipline.

**Four-layer memory governance (platform self-governance)**:
- **Admission gate**: environment snapshots (rebuildable via fs_list) and conversation recaps (covered by session_search) → rejected
- **Auto-filing**: accepted content routes to the closest matching existing file (original preserved + dated section)
- **Auto-consolidation**: >15 files triggers full-preserve merge down to 5-12 topic files (verified: 68 → 9, zero fact loss)
- **Automation isolation**: automated runs have memory_write denied — evaluation never pollutes personal memory
- **Version safety net**: skill "History" button → all-version diff + one-click rollback (auto-backup before rollback)
- **Usage-tracking badges**: every memory entry carries "used N times / possibly misleading / idle 30d" badges (see Act 16)

## Act 8: The self-evolution loop (post-run distillation → evolution proposals → human-approved landing)

**Play**:
1. Run a **complex task** (e.g. the Act-2 team research, or anything ≥12 steps)
2. When it finishes, open the **Skills page** (or the profile card in Settings) — an "Evolution Proposals" card may have appeared on top
3. Each skill-kind proposal states its verdict on the card first (does the model-visible part change; how many items to watch); click **See what changes** to read the six-point explanation and **Confirm and accept** inside it (or simply **Reject**). "View full draft" shows the LLM-drafted revision / new-skill draft / profile additions in full

**Why it's impressive**:
1. After a run, the distillation pipeline analyzes automatically: skills used × failure signals ≥2 → drafts a **skill revision**; complex task → drafts a **new skill** (deduplicated against the existing 42); 24h elapsed → extracts **profile additions**
2. Every skill-kind proposal carries a **four-field experience entry** (applies-when / lesson / run evidence / confidence %) — judge "what situation, what change, on what grounds, how sure" without reading the full draft
3. **Proposals never take effect by themselves** — accepting applies: the old skill version is backed up to `.history/` and hot-reloaded; profile additions merge in. Rejecting archives. At most one distillation call per run (cost-bounded)
4. This is the full loop: **skills improve through use + complex experience crystallizes into new skills + the profile keeps evolving — with a human gate on every step**. The agent proposes; you decide
5. If a revision draft drops one of the manifest's effect declarations (accepts code / sandboxed / brings external content), accepting it is refused — the original skill is untouched, the proposal stays pending and says which line was lost; the same holds for manual edits, import-overwrites and version rollbacks
6. **A change explanation before accepting**: at runtime the model only sees the description, parameters and safety declarations at the top of a skill manifest — the explanation says up front whether that part changes; it then lists risks (parameters the manifest declares but the script never reads, a description too long to be seen, a dropped safety declaration, a new skill that declares a script it does not have) and how to roll back (the old version is kept automatically; one click restores it). The "why" is the model's own words, marked as not verified; every other fact is computed by the platform with no model call

**Shortcut**: to induce a skill revision — make some skill fail twice (e.g. give web-search an unreachable proxy), then check the Skills page after the next run.

## Act 9: External guards (hooks — the discipline layer as an open interface × visual management)

**Play**: the repo ships with one guard (denies writes to `.env`/secret-ish paths). Open the **"Hooks"** page in the sidebar: see the grouped cards of 8 lifecycle events → find the `protect-secrets` entry under pre_tool_use → click **Test** (real execution with a sample payload; returns the verdict + raw output) → watch the **recent firing stream**.

Then ask the agent to write an `.env` file — denied, with the reason shown right in the tool result.

**Why it's impressive**: any external script (lint, company policy, sensitive-data scanning) can plug into the 8 lifecycle points — vetoing calls, rewriting tool inputs, escalating to human approval, bouncing final answers. The contract is tiny: JSON on stdin, decision JSON on stdout, exit code 2 = deny; a pre_tool_use guard that itself fails counts as denial (fail-closed). The management page does add/edit/delete, regex matching, per-entry enable/disable, and real test firing — no more hand-edited JSON.

## Act 10: Scheduled tasks that continue the same conversation (triggers × persistent inbox)

**Play**: create a trigger on the Connectors page:
- kind `cron`, spec `0 9 * * 1-5` (weekdays 9am)
- goal: `Use price-watch to check the current price of <some product URL> and append to the price log`
- **Continue session ID**: paste an existing `sess_…` (visible in the Chat sidebar)

**Why it's impressive**: the trigger no longer opens a new conversation each time — it **delivers the task into the existing session**, continuing from its latest checkpoint. Daily price checks land on the same conversation line, forming a running price log (with `price-watch`'s record format); likewise `weekly-review-planning` every Monday on the same weekly-review line. That's the "persistent inbox" semantics: recurring tasks gain **continuous memory**. Webhook triggers work the same way (`POST /api/hooks/<id>` injects body variables into the goal template).

## Act 11: Double-blind review + five-axis self-eval (delivery quality)

**Play**:
1. Have the agent produce an analysis document, then say "run dual_review on what you just wrote"
2. After any run: `POST http://127.0.0.1:3001/api/runs/<runId>/self-eval`

**Why it's impressive**: the review is **two independent reviewers that cannot see each other's conclusions** plus an arbiter on disagreement (consensus or honest escalate); the self-eval scores five axes (accuracy / completeness / clarity / actionability / concision) and **low scores must cite textual evidence** or the axis is voided — "giving myself a 5" doesn't fly here.

## Act 12: Skill factory × skill-package installation

**Play**:
1. On the Skill Builder page: "make me a skill that turns a CSV into a comparison-table Markdown", finish the conversation and submit
2. Or in Chat: "following skill_authoring's standard, solidify a weekly-report skill for me"
3. Install skills made by others: `coral install npm:<skill-pack>` (or a git URL / local directory; `--ignore-scripts` isolated install — package scripts never execute)

**Why it's impressive**: submission passes a **deterministic quality gate** (placeholder names, empty descriptions, near-duplicates get blocked with reasons). The library now holds **42 skills** — newly including blocked-page recovery (the 403/paywall fallback ladder), grounded citations, four-phase root-cause debugging, weekly review & planning, document-to-action-items, and price watch — all rewritten against the platform's own tools.

## Act 13: Embed the SDK in three lines (library shape)

**Play** (inside another Node project):

```ts
import { runAgent } from '@coral/sdk';
const result = await runAgent({ goal: 'Summarize the changes under ./docs', chat: myOpenAiCompatCall });
```

**Why it's impressive**: no server, no REST — the kernel ReAct loop is `import`ed straight into your program with **Fact Gate / Wrap-up Gate / compression / evidence all active**, writing no database; upgrade to `createRuntime()` when you need continuity (three-table persistence + skill registry; SDK-initiated runs are reviewable in the Web UI). Model access is your own chat function — gateway, local model, or test stub; no provider lock-in.

## Act 14: Ops quartet + bilingual UI (30 seconds in the terminal)

```powershell
node packages/server/bin/coral.mjs doctor    # 8-channel self-check: build freshness/port/disk/db/skills/MCP/ESTOP
node packages/server/bin/coral.mjs pause out # trip the break: all new tasks (incl. scheduled) rejected; running ones untouched
node packages/server/bin/coral.mjs resume    # release
curl http://127.0.0.1:3001/api/system/gc     # config self-cleanup scan (soft-delete + revocable log)
```

**Easter egg**: the globe icon in the sidebar toggles **EN/中文** for the entire UI (14 namespaces, preference persisted) — switch it live when your audience prefers English.

## Act 15: Knows when to converge while running (progressive budget reminders × compression signposts × recovery note)

**Play**:
1. Start a new conversation and deliberately give it a small step budget: include `"budget": {"maxSteps": 6}` in the request body (or lower the default in Settings first), then enter a multi-step task:

```
Search for plain-language explanations of these four concepts — entropy, photosynthesis, cache, quaternion — and write one summary line after each
```

2. Filter the event stream for `loop.budget_nudge` — one tier at 70% of steps ("consolidate, stop divergent exploration"), another at 85% ("stop exploring, answer from what you have")
3. Run a long-enough research task (Act 1's `/research` works), then open Time-Travel and inspect the summary message the model received after compression — it ends with a **recall signpost** ("exact numbers/paths/IDs may be distorted; re-derive or evidence_read before quoting")
4. **Fork** a run point that has a workspace bound from Time-Travel → a system-toned message right after the goal in the new conversation is the **recovery note** (event `loop.recovery_note`; full text visible in the Time-Travel checkpoint preview): "history is a snapshot, not the present — verify current real state before writing files/sending messages; never repeat an already-applied action"

**Why it's impressive**:
1. Budget reminders are **appended to the newest tool result**, never to the system prompt — the prefix cache stays valid, reminders cost nothing extra; each tier fires once; short tasks are never disturbed; unlimited budgets get reminders only (steps 20/40), never a hard stop
2. Compression summaries carry a "compression disclaimer" — the model no longer mistakes the compressed version for the original; shelved stubs without an archive **honestly declare the original unrecoverable**
3. The recovery note persists in checkpoints — a fork of the fork still carries this "save-file warning", preventing restored runs from re-sending messages or overwriting files

## Act 16: Memory health-check day (usage badges × offline audit)

**Play**:
1. Settings → long-term memory card: each file now shows small badges — **used N times** (hits from memory_read/memory_search), **possibly misleading** (red; read-during-failed-run ≥2), **idle 30d** (yellow; likely stale)
2. Click **"Offline audit"** at the top right: the platform cross-checks every memory entry against the **original trails of historical runs** (the full-text search index) — tens of seconds later you get "N entries checked, M contradictions found, K rewrite proposals pending"
3. Contradictory entries appear below as **memory-rewrite proposals** with **verbatim evidence quotes** (which run said what) for side-by-side comparison; **Accept** → the original is backed up to `.history/` and rewritten; **Reject** → archived

**Why it's impressive**:
1. One wrong memory entry pollutes **every** future conversation (each new session reads it and repeats the error with confidence) — the audit uses **raw run trails as the ground truth**, "missing evidence is not contradiction" (no false positives) and "contradictions must quote the original" (human-checkable)
2. "Possibly misleading" is **weak attribution**: a failed task is not necessarily the memory's fault, so it only gets a red badge and is **never auto-deleted** — disposal always stays with the user
3. Human gate end to end: audit → proposal → your approval → backup → rewrite; nothing ever applies silently

## Act 17: Two-way interruption (runtime follow-ups × ask-back confirmation)

**Play**:
1. Start a multi-step task (Act 1's /research). While it runs, type one more line in the input box — "only 2024 data" — and on the popup bar click **⚡ Inject now**: the message enters the running task at the **next step boundary** (never interrupting the current step; event `run.user_input_injected` logged). **📥 Queue for next turn** auto-sends it as the next round when this run finishes
2. Flip the direction — have it ask you: type "use ask_user to ask me a question first" — a **question card** appears above the input: multiple-choice + ★ recommended + an "Other (free text)" box; submitting resumes the task immediately, and your answer enters the conversation as a tool result
3. Multiple questions coexist: switch between them via the pills at the top of the card (Q1 / Q2), answer in any order
4. Settings → run-budget card gains an **ask-user timeout** (default 0 = wait indefinitely; >0 = proceed with the recommended/best guess after the timeout and state the assumption)

**Why it's impressive**:
1. **Inject now** shares the same gate as teammate messages (step-boundary injection: never interrupts the running step); if the follow-up changes direction significantly, the injection carries a "rewrite your todo list first" nudge — you watch the checklist re-plan live in the UI
2. Asking back is a **tool, not a skill** — tool definitions are present on every request, so there is no "should have asked but never invoked the skill" miss; only high-impact decisions get asked (≤3 per task, so asking can't become an escape hatch); evaluation/automation sessions never block — the model proceeds with a stated assumption
3. Q&A lands in checkpoints — fork from the step before the question to **re-run with a different answer** (same start point, controlled comparison)
4. Fixes an old hazard along the way: sending while a run executes no longer silently starts a second parallel run — you explicitly choose inject or queue


## Act 18: Deliveries ship with their own inspection report (acceptance checklist × independent checker × one-rule-per-mistake)

**Play**:
1. Start a deliverable task in a bound workspace (e.g. "create top3.md listing the 2024 top-3 BEV sales, ending with a 'Sources' section"). The execution log shows a `verify.criteria` event — the **acceptance checklist generated at task start** (3-7 binary pass/fail lines); if the task has a substantive ambiguity (readings that would materially change the deliverable, e.g. "one page" undefined), the model ask_users for the exact caliber and takes conventional defaults for mere details — checklist generation doubles as the cheapest ambiguity detector
2. When it finishes, a **verdict card** appears above the input: level badge (L4 all-pass with evidence / L3 pass with some unverifiable / L2 has failures) plus per-line results (✓/✗/? with evidence). If round one had failures, the verification gate already bounced it back for fixing (bounded at 2 rounds)
3. Click **"promote to permanent check"** next to a failed line — it enters the workspace CHECKS.md; run a similar task and the generated checklist **auto-loads the accumulated line** (the checklist grows itself through use)
4. Settings → memory card gains an **entity index** section (toggle + auto-activation threshold + backfill button); Settings → run-budget card gains a **delivery verification** toggle

**Why it's impressive**:
1. Checker–maker isolation: the checklist is generated only from the goal and accumulated checks (never the product); the verdict considers only checklist + final answer + artifact contents — artifact content overrides the model's own claims
2. Default deny: missing verdicts count as failed; unverifiable lines are marked honestly rather than guessed PASS; after 3 failing rounds it force-passes and escalates to the human
3. One rule per mistake: every error you catch by hand becomes a permanent check line — the same mistake never happens twice

## Act 19: Task center × pause & continue × progress reports

**Play**:
1. Start a multi-step task (e.g. Act 1's /research). While it runs, click **Pause task** above the composer: the run stops at the current step, the output so far stays in the conversation, and the status shows "Paused"
2. Click **Continue task**: a new turn picks up from the last saved checkpoint and the output so far — the conversation is marked "Resumed from previous progress", and the final answer integrates the valid progress with the new results
3. To change the request: click **Edit**, rewrite the sentence, then **Save and continue** — the original run stops and the valid progress carries into a new version (the original conversation is kept; files already written and external actions are not undone)
4. Start another task and click **Interim report** while it runs: at the next step the model reports the stage conclusions verified so far, then continues automatically; what you end up with is one integrated, complete answer
5. Open the **Tasks** page in the sidebar: chats, workflows and scheduled/triggered tasks share one paginated list — paused runs show "Paused", runs awaiting confirmation show "Needs input"; click one to return to its conversation

**Why it's impressive**:
1. Long tasks no longer have to run in one breath: they can be stopped, resumed and revised — continuation restores from checkpoints, not from the model's memory
2. An interim report costs no extra step of "asking for status": you get verified interim conclusions whenever you want, and the task keeps going
3. "Edit" is changing your mind with the progress kept: the old run's execution record stays available for fact-checking, its instructions are void, and the new request is authoritative

## Act 20 (closing line)

> "Other agent demos show 'what the model can do'. CORAL shows 'how the runtime makes sure the model does it right — and gets better with use' — blind edits refused, rhetoric bounced, runs that list unfinished work yet stop get sent back to finish it, oversized results archived, teams under a budget watchdog, mid-budget runs told to converge, wrong memories caught by the offline audit, long runs that can be paused and picked up again, stalls get broken up, restarts leave no zombies, model-written code cannot leave its sandbox, and a skill's safeguard lines cannot be dropped by a revision. None of it depends on model discipline; all of it is deterministic code, event-logged, and time-replayable. And every task it runs feeds three flywheels: skills revised through use, complex experience crystallizing into new skills, and the entire conversation history becoming full-text searchable — the agent proposes, the human decides."
