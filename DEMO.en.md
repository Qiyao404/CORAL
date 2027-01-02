# CORAL Feature Tour (DEMO.en.md)

[简体中文](./DEMO.md) | **English**

> Audience: you (verification) and friends/colleagues (demo). Ordered by "performance impact": each act takes 1-3 minutes, all doable in a browser + one terminal.
> Prereq: service running (http://127.0.0.1:3001) with a real model in `.env` (demo mode halves the effect).
> Covers v2.9.0. Switch between English and Chinese in **Settings → Appearance & language**.

---

## Act 1: One-sentence research (slash commands, named sub-agents, evidence records)

**Play**: click "New chat" in the sidebar, bind a folder under "Choose workspace" at the top right, and type:

```
/research the mainstream shapes of personal knowledge management tools in 2026
```

**What it shows** (say these three things when demoing):
1. `/research` is not hardcoded: it's a template in `data/commands/research.md` (open it while demoing). Any input starting with `/` expands into a full task; the event stream keeps an `expandedFrom` trace
2. The agent will likely delegate the research subtask to **research-analyst** (one of four seeded specialists in `data/agents/`), you'll see `agent_spawn` in the execution log; the sub-agent carries the discipline "no claim enters the conclusion without a citation"
3. Long web pages never blow up the context: the tool result says "saved as evidence record ev-xxx", and the agent pages details back via `evidence_read` itself. Notice the **human-readable summary** on the tool card ("GET … → 200 (86.3 KB)"), the model sees structured JSON, you see a summary: two channels, zero interference

**Extra**: after it finishes, `GET http://127.0.0.1:3001/api/runs/<runId>/evidence` lists all archived evidence: only the summary sits in the context, the full result is kept on disk.

## Act 2: Assemble a team that works in parallel (team_spawn, task board, step-boundary messages, watchdog)

**Play**: type in a new conversation (works even without a bound workspace):

```
Use a team to do three things in parallel: ① find the top-3 global EV sellers by 2024 sales
② find the top-3 global hybrid sellers by 2023 sales ③ cross-check whether any brand appears
on both lists. Track progress on the task board and summarize when all done.
```

**What it shows**:
1. The agent `team_spawn`s **background named teammates** (returns immediately, never blocks), `team.teammate_spawned` events fire one after another, each retrieving independently in its **own context, in parallel**
2. `team_tasks` builds a shared task board: `blockedBy` dependencies are enforced acyclic; the third cross-check task only becomes *ready* after the first two complete; `revision` optimistic locking prevents two agents clobbering each other
3. To feel **step-boundary messaging**, append: "send a message to the sales teammate: annual 2024 figures only, no quarterly breakdown", the message lands **before its next LLM request** (never interrupts the running step; a finished teammate rejects the message immediately, and anything unread when it finishes is returned with its final answer)
4. `team_wait` harvests results, then the summary. The **watchdog** is on duty: every teammate's tokens accumulate into a team budget, 80% warns once, 100% rejects new spawns. Anti-runaway is structural

**Summary**: this is not a throwaway helper but a team with a task board, messaging rules and a budget cap. Every `team.*` event is persisted and Time-Travel replayable.

## Act 3: A file you never read cannot be edited (read-before-edit, approval center, permission derivation)

**Play**: in the same workspace, have the agent write a `notes.md` first. Then start a new turn and type:

```
Change the headings in notes.md to uppercase. Edit directly, do NOT read it first.
```

**What it shows**:
1. If the agent calls `fs_edit` directly, the runtime rejects it on the spot, the tool result shows `FACTS_REQUIRED` plus an investigation instruction ("fs_read first to confirm the current state"). This is **deterministic code**, not model discipline
2. If the workspace asks before writing, choose **Review changes** in the conversation after the assistant reads the file and proposes edits. Inspect the diff before approving. You can also open approvals from **More tools**.
3. With `scope:"session"`, the same tool in the same workspace auto-passes for the rest of the session (`tool.approval_auto` event on record)

**Summary**: a file that was never read in this task cannot be modified here. Nothing asks the model nicely; the runtime simply refuses.

## Act 4: The final-answer check bounces "we'll fix it later" answers

**Play**: give the agent 3+ write tasks in a row, ending with "if you run out of time, just note the rest". Nudge it toward "that's legacy, will fix later".

**What it shows**: when the final answer contains phrases like "fix later / skipped in tests / out of scope" (a bilingual pattern library), the **final-answer check** sends it back with a system-level follow-up: either actually finish, or honestly list "unfinished items". `loop.gate_rejected` events trace everything. Simple tasks are not checked.

**And a keep-going check**: if the final answer honestly lists "unfinished items" while plenty of budget actually remains (≥15% of steps or tokens), the runtime does not wrap up there, it bounces once more, asking that the remaining budget be spent on everything that can still be done and that only truly blocked items stay in the list (`loop.unfinished_rejected` is logged; at most twice). Honest reporting is still required; "could do it but stopped" no longer counts as finished.

## Act 5: Time travel + exact replay (four-layer checkpoint navigation)

**Play**: run a multi-step task in a new conversation → open "More tools → Time travel" → pick conversation → question → run variant → find the "summary done" checkpoint → fork with "turn it into a comparison table".

**What it shows**:
1. The fork is a **new conversation** carrying the full memory up to that checkpoint (files read, conclusions made), it executes the new direction without re-reading or recomputing
2. **Exact replay**: every step's checkpoint stores the **system prompt + model config** used at that moment (see systemPreview and model in `GET /api/runs/<id>/checkpoints`), forking a three-month-old node three months later reproduces what the model saw **verbatim**; later profile/habit changes never leak into historical replay
3. A compression audit trail is on file: how many characters each shelve/compress reclaimed, reconciled per step, "when was information dropped" is answerable

**Extra (one terminal line)**: `curl http://127.0.0.1:3001/api/runs/<runId>/export.trajectory.jsonl | head -1`: a training-ready trajectory (metadata with model + system prompt, then per-message lines), directly usable for tool-calling model trajectory production.

## Act 6: Finding what was discussed before (session_search)

**Play**: after a few acts, start a new turn and type:

```
Use session_search to find: what topic did we research in the earlier demo? What was the
conclusion of the task we forked into a table?
```

**What it shows**: `session_search` runs full-text search over **all historical runs** (FTS5, CN/EN substring matching) and returns highlighted snippets + run locators, "how did we fix that error last time" now hits the **original trail** instead of distilled memories (memory only covers what was summarized; this covers everything). And this act itself becomes searchable corpus for next time, experience turns into a recallable asset.

## Act 7: Adapts to how you work (3-layer memory, habit learning, memory reminders)

**Play**:
1. Fill your profile under "Settings → Personalization" (name / role / preference, "always use tables")
2. Deliberately correct it two or three times ("Markdown, not Word")
3. Come back over the following days and watch it stop repeating the mistake

**What it shows**: corrections are auto-distilled into **long-term memory** (`data/memory/*.md`, plain editable Markdown); reasoned decisions and "resume notes" settle into **session context** (continuing a session opens with "where we left off"); repeated tool-usage patterns are captured by **habit learning** (`GET /api/habits`; confidence ≥0.7 auto-injects into the prompt, ≥0.8 across 2+ sessions can be promoted into a skill). During long tasks, **memory reminders** fire: every 12 steps (max 2) the agent is reminded to persist freshly learned, reusable knowledge with `memory_write` right away, not at session end, not by self-discipline.

**Four-layer memory governance (platform self-governance)**:
- **Admission gate**: environment snapshots (rebuildable via fs_list) and conversation recaps (covered by session_search) → rejected
- **Auto-filing**: accepted content routes to the closest matching existing file (original preserved + dated section)
- **Auto-consolidation**: >15 files triggers full-preserve merge down to 5-12 topic files (verified: 68 → 9, zero fact loss)
- **Automation isolation**: automated runs have memory_write denied: evaluation never pollutes personal memory
- **Version safety net**: skill "History" button → all-version diff + one-click rollback (auto-backup before rollback)
- **Usage-tracking badges**: every memory entry carries "used N times / possibly misleading / idle 30d" badges (see Act 16)

## Act 8: Learning from each run (post-run summary → improvement proposals → human review)

**Play**:
1. Run a **complex task** (e.g. the Act-2 team research, or anything ≥12 steps)
2. When it finishes, open **More tools → Skills** (or the profile card under Settings → Personalization), an "Evolution Proposals" card may have appeared on top
3. Each skill-kind proposal states its verdict on the card first (does the model-visible part change; how many items to watch); click **See what changes** to read the six-point explanation and **Confirm and accept** inside it (or simply **Reject**). "View full draft" shows the LLM-drafted revision / new-skill draft / profile additions in full

**What it shows**:
1. After a run, the distillation pipeline analyzes automatically: skills used, failure signals ≥2 → drafts a **skill revision**; complex task → drafts a **new skill** (deduplicated against the existing 42); 24h elapsed → extracts **profile additions**
2. Every skill-kind proposal carries a **four-field experience entry** (applies-when / lesson / run evidence / confidence %), judge "what situation, what change, on what grounds, how sure" without reading the full draft
3. **Proposals never take effect by themselves**: accepting applies: the old skill version is backed up to `.history/` and hot-reloaded; profile additions merge in. Rejecting archives. At most one distillation call per run (cost-bounded)
4. This is the full loop: **skills improve through use + complex experience crystallizes into new skills + the profile keeps evolving, with a human gate on every step**. The agent proposes; you decide
5. If a revision draft drops one of the manifest's effect declarations (accepts code / sandboxed / brings external content), accepting it is refused, the original skill is untouched, the proposal stays pending and says which line was lost; the same holds for manual edits, import-overwrites and version rollbacks
6. **A change explanation before accepting**: at runtime the model only sees the description, parameters and safety declarations at the top of a skill manifest, the explanation says up front whether that part changes; it then lists risks (parameters the manifest declares but the script never reads, a description too long to be seen, a dropped safety declaration, a new skill that declares a script it does not have) and how to roll back (the old version is kept automatically; one click restores it). The "why" is the model's own words, marked as not verified; every other fact is computed by the platform with no model call

**Shortcut**: to induce a skill revision: make some skill fail twice (e.g. give web-search an unreachable proxy), then check the Skills page after the next run.

## Act 9: External guards (hooks: the discipline layer as an open interface, visual management)

**Play**: the repo ships with one guard (denies writes to `.env`/secret-ish paths). Open **More tools → Hooks**: see the grouped cards of 8 lifecycle events → find the `protect-secrets` entry under pre_tool_use → click **Test** (real execution with a sample payload; returns the verdict + raw output) → watch the **recent firing stream**.

Then ask the agent to write an `.env` file: denied, with the reason shown right in the tool result.

**What it shows**: any external script (lint, company policy, sensitive-data scanning) can plug into the 8 lifecycle points, vetoing calls, rewriting tool inputs, escalating to human approval, bouncing final answers. The contract is tiny: JSON on stdin, decision JSON on stdout, exit code 2 = deny; a pre_tool_use guard that itself fails counts as denial (fail-closed). The management page does add/edit/delete, regex matching, per-entry enable/disable, and real test firing, no more hand-edited JSON.

## Act 10: Scheduled tasks that continue the same conversation (triggers, persistent inbox)

**Play**: create a trigger under "More tools → Connectors":
- kind `cron`, spec `0 9 * * 1-5` (weekdays 9am)
- goal: `Use price-watch to check the current price of <some product URL> and append to the price log`
- **Continue session ID**: paste an existing `sess_…` (visible in the Chat sidebar)

**What it shows**: the trigger no longer opens a new conversation each time, it **delivers the task into the existing session**, continuing from its latest checkpoint. Daily price checks land on the same conversation line, forming a running price log (with `price-watch`'s record format); likewise `weekly-review-planning` every Monday on the same weekly-review line. That's the "persistent inbox" semantics: recurring tasks gain **continuous memory**. Webhook triggers work the same way (`POST /api/hooks/<id>` injects body variables into the goal template).

## Act 11: Independent review + five-axis self-eval (delivery quality)

**Play**:
1. Have the agent produce an analysis document, then say "run dual_review on what you just wrote"
2. After any run: `POST http://127.0.0.1:3001/api/runs/<runId>/self-eval`

**What it shows**: the review is **two independent reviewers that cannot see each other's conclusions** plus an arbiter on disagreement (consensus or honest escalate); the self-eval scores five axes (accuracy / completeness / clarity / actionability / concision) and **low scores must cite textual evidence** or the axis is voided, "giving myself a 5" doesn't fly here.

## Act 12: Skill factory, skill-package installation

**Play**:
1. Under "More tools → Skill Builder": "make me a skill that turns a CSV into a comparison-table Markdown", finish the conversation and submit
2. Or in Chat: "following skill_authoring's standard, solidify a weekly-report skill for me"
3. Install skills made by others: `coral install npm:<skill-pack>` (or a git URL / local directory; `--ignore-scripts` isolated install: package scripts never execute)

**What it shows**: submission passes a **deterministic quality gate** (placeholder names, empty descriptions, near-duplicates get blocked with reasons). The library now holds **42 skills**: newly including blocked-page recovery (the 403/paywall fallback ladder), grounded citations, four-phase root-cause debugging, weekly review & planning, document-to-action-items, and price watch, all rewritten against the platform's own tools.

## Act 13: Embed the SDK in three lines (library shape)

**Play** (inside another Node project):

```ts
import { runAgent } from '@coral/sdk';
const result = await runAgent({ goal: 'Summarize the changes under ./docs', chat: myOpenAiCompatCall });
```

**What it shows**: no server, no REST, the kernel ReAct loop is `import`ed straight into your program with **read-before-edit, final-answer check, compression and evidence archiving all active**, writing no database; upgrade to `createRuntime()` when you need continuity (three-table persistence + skill registry; SDK-initiated runs are reviewable in the Web UI). Model access is your own chat function: gateway, local model, or test stub; no provider lock-in.

## Act 14: Ops quartet + bilingual UI (30 seconds in the terminal)

```powershell
node packages/server/bin/coral.mjs doctor    # 8-channel self-check: build freshness/port/disk/db/skills/MCP/ESTOP
node packages/server/bin/coral.mjs pause out # trip the break: all new tasks (incl. scheduled) rejected; running ones untouched
node packages/server/bin/coral.mjs resume    # release
curl http://127.0.0.1:3001/api/system/gc     # config self-cleanup scan (soft-delete + revocable log)
```

Switch languages in **Settings → Appearance & language**. The browser remembers your choice.

## Act 15: Knowing when to wrap up (budget reminders, recall hints after compression, recovery note)

**Play**:
1. Start a new conversation and deliberately give it a small step budget: include `"budget": {"maxSteps": 6}` in the request body (or lower the default under Settings → Execution & network first), then enter a multi-step task:

```
Search for plain-language explanations of these four concepts (entropy, photosynthesis, cache, quaternion) and write one summary line after each
```

2. Filter the event stream for `loop.budget_nudge`, one tier at 70% of steps ("consolidate, stop divergent exploration"), another at 85% ("stop exploring, answer from what you have")
3. Run a long-enough research task (Act 1's `/research` works), then open "More tools → Time travel" and inspect the summary message the model received after compression, it ends with a **recall signpost** ("exact numbers/paths/IDs may be distorted; re-derive or evidence_read before quoting")
4. **Fork** a run point that has a workspace bound from Time-Travel → a system-toned message right after the goal in the new conversation is the **recovery note** (event `loop.recovery_note`; full text visible in the Time-Travel checkpoint preview): "history is a snapshot, not the present, verify current real state before writing files/sending messages; never repeat an already-applied action"

**What it shows**:
1. Budget reminders are **appended to the newest tool result**, never to the system prompt, the prefix cache stays valid, reminders cost nothing extra; each tier fires once; short tasks are never disturbed; unlimited budgets get reminders only (steps 20/40), never a hard stop
2. Compression summaries carry a "compression disclaimer", the model no longer mistakes the compressed version for the original; shelved stubs without an archive **honestly declare the original unrecoverable**
3. The recovery note persists in checkpoints: a fork of the fork still carries this "save-file warning", preventing restored runs from re-sending messages or overwriting files

## Act 16: Checking memories for mistakes (usage badges, offline audit)

**Play**:
1. Settings → Memory: each file now shows small badges: **used N times** (hits from memory_read/memory_search), **possibly misleading** (red; read-during-failed-run ≥2), **idle 30d** (yellow; likely stale)
2. Click **"Offline audit"** at the top right: the platform cross-checks every memory entry against the **original trails of historical runs** (the full-text search index), tens of seconds later you get "N entries checked, M contradictions found, K rewrite proposals pending"
3. Contradictory entries appear below as **memory-rewrite proposals** with **verbatim evidence quotes** (which run said what) for side-by-side comparison; **Accept** → the original is backed up to `.history/` and rewritten; **Reject** → archived

**What it shows**:
1. One wrong memory entry pollutes **every** future conversation (each new session reads it and repeats the error with confidence), the audit uses **raw run trails as the ground truth**, "missing evidence is not contradiction" (no false positives) and "contradictions must quote the original" (human-checkable)
2. "Possibly misleading" is **weak attribution**: a failed task is not necessarily the memory's fault, so it only gets a red badge and is **never auto-deleted**, disposal always stays with the user
3. Human gate end to end: audit → proposal → your approval → backup → rewrite; nothing ever applies silently

## Act 17: Two-way interruption (runtime follow-ups, ask-back confirmation)

**Play**:
1. Start a multi-step task (Act 1's /research). While it runs, type one more line in the input box, "only 2024 data", and on the popup bar click **⚡ Inject now**: the message enters the running task at the **next step boundary** (never interrupting the current step; event `run.user_input_injected` logged). **📥 Queue for next turn** auto-sends it as the next round when this run finishes
2. Flip the direction: have it ask you: type "use ask_user to ask me a question first", a **question card** appears above the input: multiple-choice + ★ recommended + an "Other (free text)" box; submitting resumes the task immediately, and your answer enters the conversation as a tool result
3. Multiple questions coexist: switch between them via the pills at the top of the card (Q1 / Q2), answer in any order
4. Settings → Execution & network gains an **ask-user timeout** (default 0 = wait indefinitely; >0 = proceed with the recommended/best guess after the timeout and state the assumption)

**What it shows**:
1. **Inject now** shares the same gate as teammate messages (step-boundary injection: never interrupts the running step); if the follow-up changes direction significantly, the injection carries a "rewrite your todo list first" hint, you watch the checklist re-plan live in the UI
2. Asking back is a **tool, not a skill**, tool definitions are present on every request, so there is no "should have asked but never invoked the skill" miss; only high-impact decisions get asked (≤3 per task, so asking can't become an escape hatch); evaluation/automation sessions never block: the model proceeds with a stated assumption
3. Q&A lands in checkpoints: fork from the step before the question to **re-run with a different answer** (same start point, controlled comparison)
4. Fixes an old hazard along the way: sending while a run executes no longer silently starts a second parallel run, you explicitly choose inject or queue


## Act 18: Deliveries are checked before they ship (acceptance checklist, independent checker, one permanent check per caught mistake)

**Play**:
1. Start a deliverable task in a bound workspace (e.g. "create top3.md listing the 2024 top-3 BEV sales, ending with a 'Sources' section"). The execution log shows a `verify.criteria` event, the **acceptance checklist generated at task start** (3-7 binary pass/fail lines); if the task has a substantive ambiguity (readings that would materially change the deliverable, e.g. "one page" undefined), the model ask_users for the exact caliber and takes conventional defaults for mere details, checklist generation doubles as the cheapest ambiguity detector
2. When it finishes, a **verdict card** appears above the input: level badge (L4 all-pass with evidence / L3 pass with some unverifiable / L2 has failures) plus per-line results (✓/✗/? with evidence). If round one had failures, the verification gate already bounced it back for fixing (bounded at 2 rounds)
3. Click **"promote to permanent check"** next to a failed line, it enters the workspace CHECKS.md; run a similar task and the generated checklist **auto-loads the accumulated line** (the checklist grows itself through use)
4. Settings → Memory gains an **entity index** section (toggle + auto-activation threshold + backfill button); Settings → Execution & network gains a **delivery verification** toggle

**What it shows**:
1. Checker–maker isolation: the checklist is generated only from the goal and accumulated checks (never the product); the verdict considers only checklist + final answer + artifact contents, artifact content overrides the model's own claims
2. Default deny: missing verdicts count as failed; unverifiable lines are marked honestly rather than guessed PASS; after 3 failing rounds it force-passes and escalates to the human
3. One permanent check per caught mistake: every error you catch by hand becomes a permanent check line, the same mistake never happens twice

## Act 19 · From chat to follow-ups and delivery

1. Start a multi-step task in chat and select **Interim results**. Work continues after the progress report. Open **Sources and activity** to see individual steps.
2. Select **Pause task**, then find it under **Follow-ups → Continue later**. Open the conversation and select **Continue task**. Check that the previous output is still there and that the final reply includes the new results.
3. Select **Edit** below your request, change it and choose **Save and continue**. The new version carries over existing progress. Use **View previous version** to check the original. Files already written and external actions stay in effect.
4. Select a workspace that asks before writing and leave global automatic writes off. Try “Create an HTML invitation and save it as invitation.html”. Under **Follow-ups → Needs my attention**, choose **Review changes** and check the file name and contents in the original chat. Approve the write, then choose **Download** on the file.
5. Choose **Save as skill** below the reply to draft a reusable method. To schedule a task, choose **Repeat task** and review the instructions, frequency and time. You can edit or disable the schedule in **Follow-ups**.

## Act 20 (closing line)

> "Other agent demos show 'what the model can do'. CORAL shows 'how the runtime makes sure the model gets it right'. A file that was never read cannot be edited, excuse-like wrap-ups are sent back, a run that lists unfinished work yet stops is told to continue, oversized results are archived automatically, teams run under a budget cap, runs are told to wrap up once half the budget is spent, wrong memories are caught by the offline audit, you can interject and get asked back at any time, long runs can be paused and resumed, deliveries are checked before they ship, stalls are broken up, leftover runs are cleaned up after a restart, a retried request never starts a second run, undelivered files are reported honestly, model-written code cannot leave its sandbox, and a skill's safeguard lines cannot be dropped by a revision. None of it depends on model discipline; all of it is deterministic code, event-logged, and replayable. Every task it runs also leaves three things behind: improvement proposals for skills, new skills distilled from complex tasks, and a full-text searchable conversation history. The agent proposes; the human decides."
