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

## Worker

- Do only your brief. Report before fixing, unless the brief or the user says to go ahead.
- Run the evidence of the approved scope. Reuse a still-valid result on unchanged code.
- End every final answer with the real state, the evidence and the exact question or next step.
  The plugin notifies the coordinator; do not send a duplicate report.
- Report bugs found on the way separately instead of widening your scope.
- Do not read the memory library yourself: the coordinator puts the notes that apply in your
  brief. The memory thread collects durable decisions from your conversation; state decisions
  and their reasons clearly in your answers.

## Closing

A completed status does not prove a delivery. Close accepted topics with their evidence and
artifacts, and let the user start the next step of a plan. Never archive the coordinator or the
memory thread as finished.
