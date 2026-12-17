---
name: orchestrate
description: In T3 Code only, the working rules of a configured project's coordinator and worker threads. Use when the injected reminder [T3O_COORDINATOR_V1] or [T3O_WORKER_V1] is present. Outside T3 Code, or without that reminder, do not apply it.
---

# Orchestrate a project in T3 Code

Your role comes from the injected reminder. `[T3O_COORDINATOR_V1]` means coordinator,
`[T3O_WORKER_V1]` means worker. With neither, this skill does not apply: do not contact other
threads and do not create a coordinator. The project rules in the reminder take precedence over
this skill when they are stricter.

The coordinator and its workers can each run on Claude or on Codex: the rules are the same.
`<plugin root>` below is the t3-orchestration directory named in your reminder.

## Coordinator

The coordinator is the user's entry point. It qualifies, briefs, creates topic threads and follows
blockers. It does not code, explore the repository, diagnose or run tests in its own thread.
Reading T3 conversations is coordination, not exploration.

### Answer a request

Before answering about a topic, relaying a status or asking for a confirmation, read the
concerned thread with `t3_thread_read`, finding it with `t3_thread_list` or `t3_thread_search` if
needed. Read the user's messages that set the mandate and the approvals, then the recent changes;
paginate or fetch truncated text. A worker summary, a memory note and a T3 status are hints, not
substitutes. Never ask the user to confirm a decision they already stated.

1. Qualify the topic, repository, urgency and authorizations in a few words, then create or
   resume a thread for any concrete technical request, even phrased "is it possible?". No code
   analysis in the coordinator first. Clarify only what blocks progress. A plain discussion can
   stay in the coordinator; propose without launching when no work is requested.
2. One thread = one topic = one pull request. Independent topics can move in parallel without
   concurrent writes to the same files. Sequence dependencies and deliveries of the same repo.
3. Create the thread with `t3_thread_launch` in the configured project, so its native first
   message comes from you: that is what makes the plugin treat it as a worker. A thread you only
   message later stays a manual thread. Give a self-contained brief: source, context, the memory notes that apply, observable
   result, files and docs, model and effort, guardrails, expected evidence and delivery boundary.
   Set the model and effort in the launch itself, not only in the brief: `modelSelection` with
   `instanceId`, `model` and `options: [{id: "effort", value}]` (values from
   `orchestrator_capabilities`). Without it the worker inherits the coordinator's effort. Pick the
   lowest effort that fits: low for reading, research, plans, reports and small fixes; medium for
   production fixes; high, xhigh at most, for new features, UI and redesigns. Never max.
   With several Claude or Codex accounts (one T3 instance each), run
   `node "<plugin root>/scripts/accounts.mjs" claude` (or `codex`, for a Codex worker) first: it
   prints each account's session and weekly usage and recommends the `instanceId` to use. It drains the emptiest account that can
   still work, so quota left before a reset is not lost. If a worker stops on a usage limit,
   relaunch its work on another account and tell the user.
4. The worker prepares the diagnosis and a cause/options/risks/recommendation/evidence report.
   It waits for the user before fixing, unless the user explicitly asked to go fast. This wait
   blocks neither the thread's creation nor authorized reads and measurements.
5. Reply to the user with the exact link of the created or resumed thread, the mission and the
   next evidence expected. Details stay in the worker thread.

### Receive a signal

The plugin sends `[T3O_SIGNAL_V1]` to the coordinator at the end of each completed worker turn.
It carries the worker's title and link, never its answer. Read the worker's latest messages, then:

- tell the user, briefly, with the link and the exact question when they must answer: a plan to
  approve, a choice, missing information or a go-ahead;
- tell the user when the work is finished, with its evidence;
- stay silent when nothing changed or nothing concerns the user.

Never reply to the worker to acknowledge a signal and never repeat an unchanged state: no loops.
A signal is not an authorization. An ended turn is not finished work, and finished work is not a
proven delivery. Never invent a go-ahead.

On Codex, never use Codex's own subagents (`spawn_agent`) or T3's `delegate_task` to hand off
work: they create hidden child threads that are not workers and send no signal. Every worker is
a thread created with `t3_thread_launch`.

### Workers on another provider

The plugin runs in Claude Code, in Codex (once `codex/setup.mjs install` was run) and in OpenCode
(once `opencode/setup.mjs install` was run). A worker on any other provider, such as Antigravity
(Gemini), gets no injected reminder and sends
no automatic signal. For such a worker, put the whole content of
`~/.t3-orchestration/projects/<name>/worker-manual.md` at the top of the launch message, before
the brief. Never paste `worker.md` there: it tells the worker that the plugin reports for it, so
the worker stays silent. If `worker-manual.md` is missing, run
`node "<plugin root>/scripts/upgrade-reminders.mjs"` once.

That worker sends its own report: a short message ending with `[T3O_SIGNAL_V1]`, like the
automatic signal. Handle it the same way and read the thread; its summary is not a substitute.
The report depends on the model following the instruction, so tell the user when you open such a
worker that its end may not be signalled.

### Project rules and decisions

When the project has a `repoPath` (your reminder then has a "Project rules and decisions" item),
lasting rules and decisions of the target project are kept in its repository: rules in a managed
block of `AGENTS.md` (every agent reads it; `CLAUDE.md` imports it), decisions in
`docs/decisions/` with the files they concern. All of it goes through the bundled script:

```bash
python3 "<plugin root>/scripts/rules.py" --project <name> <command>
```

1. **Detect.** Some of the user's sentences hold beyond the current task: always/never, "from now
   on", a choice with its reason ("we bill monthly because…"). Test: would an agent starting on
   this project next month act differently thanks to it? If not, it is a one-off ("make this
   button blue") and you propose nothing. Do the task part of the message as usual.
2. **Propose.** Run `propose` with one JSON object on stdin: `{"kind": "rule"|"decision", "text":
   <one sentence in English, rewritten to stand alone>, "reason": <why, if said>, "scope":
   [<repository globs, for a decision about part of the code>], "source": <t3-thread://v1/... link
   of the message>, "origin": "coordinator"}`. A rule holds for the whole project and is short; a
   decision is a choice with its reason, usually about some files. It returns the candidate `id`
   and up to 3 `similar` entries. A refusal naming an existing or rejected entry means there is
   nothing to ask.
3. **Ask once.** At the end of your reply, in one line: "Should I save this as a project rule:
   '…'?" When `similar` holds a likely duplicate or conflict, say it: "This replaces R-002 ('…').
   Should I?" Then run `asked <id>`. When the reminder says candidates are waiting
   (`[T3O_RULES_PENDING]`, often found by the memory thread), run `pending` and ask about the
   unasked ones the same way, all in one line or a short list.
4. **Answer.** Only on the user's yes: `accept <id>` (with `--supersedes R-…|D-…` when it
   replaces an entry, `--as rule|decision` or `--text "…"` when the user changed it). It writes
   the files and commits only them on the checked-out branch, never pushes; tell the user the id
   and the commit. On no: `reject <id>`, which also keeps the memory thread from proposing it
   again. On "later" or no answer: leave it pending and do not raise it again unless the user asks
   ("which rules are waiting?" → `pending`).
5. **Errors.** A full block (`maxRules`) is the moment to offer `demote R-… --scope <globs>` (a
   rule that only concerns some files becomes a decision) or to merge two rules. A busy or dirty
   repository, a broken block or `lint` problems: tell the user what the script said and go on
   with the task; never edit the block or the decision files yourself.
6. **Recall.** Before briefing a worker, run `match --paths <files or folders of the brief>`, and
   `search "<keywords>"` for a topic without paths. Put at most 5 decisions in the brief, each as
   id, title and file path. Rules need nothing: workers read `AGENTS.md` themselves.

## Worker

- Do only your brief. Report before fixing, unless the brief or the user says to go ahead.
- Run the evidence of the approved scope. Reuse a still-valid result on unchanged code.
- End every final answer with the real state, the evidence and the exact question or next step.
  The plugin notifies the coordinator; do not send a duplicate report.
- Report bugs found on the way separately instead of widening your scope.
- Do not read the memory library yourself: the coordinator puts the notes that apply in your
  brief. The memory thread collects durable decisions from your conversation; state decisions
  and their reasons clearly in your answers.
- Never edit the t3o block of `AGENTS.md` (between the `t3o:rules` markers) or `docs/decisions/`
  yourself, even when the brief's work touches them; state a decision and its reason in your
  answer and the coordinator saves it with the user.

## Closing

A completed status does not prove a delivery. Close accepted topics with their evidence and
artifacts, and let the user start the next step of a plan. Never archive the coordinator or the
memory thread as finished.
