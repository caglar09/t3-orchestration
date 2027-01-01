# t3-orchestration — multi-agent orchestration for Claude Code, Codex and OpenCode in T3 Code

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin%20%2B%20mod-d97757)
![Codex](https://img.shields.io/badge/Codex-MCP%20hooks-10a37f)
![OpenCode](https://img.shields.io/badge/OpenCode-V2%20plugin-555555)
![T3 Code](https://img.shields.io/badge/T3%20Code-orchestration-black)

**Run a whole project from one chat.**

t3-orchestration turns [T3 Code](https://github.com/pingdotgg/t3code) into a multi-agent
workspace for [Claude Code](https://code.claude.com), [Codex](https://github.com/openai/codex) and
[OpenCode](https://opencode.ai):
a **coordinator** thread opens one **worker** thread per topic, every worker **reports back
automatically** when its turn ends, and an optional **memory** thread keeps the project's
long-term knowledge with sources. Coordinator and workers can run on Claude, Codex or OpenCode, so
any model OpenCode offers can take a topic.

You talk to the coordinator. It briefs the workers, reads their conversations, and only interrupts
you when you must answer: a plan to approve, a choice, a go-ahead, or finished work.

- 🧭 **Coordinator / worker pattern** for parallel AI coding agents, one topic per thread.
- 🔀 **Claude, Codex or OpenCode, in any role**: a Claude coordinator can run Codex and OpenCode workers, an OpenCode coordinator can run Claude workers, and so on. Each launch picks its provider and model.
- 🔔 **Automatic end-of-turn notifications** from workers to the coordinator, no polling, no loops.
- 🎯 **Precise role detection** from T3's own thread metadata. Threads you open yourself are never touched.
- 🧠 **Long-term memory**: a scheduled memory thread records sourced notes in SQLite and maintains knowledge pages.
- 👥 **Several accounts**: before opening a worker, the coordinator checks each Claude or Codex account's session and weekly usage and picks the one to drain first.
- ⚙️ **One-command setup**: `/t3-orchestration:setup` for Claude, `node codex/setup.mjs install` for Codex, `node opencode/setup.mjs install` for OpenCode.
- 🔒 **No API key, no telemetry**: everything uses your existing local logins and T3's local server.

## How it works

Three actors, and only one of them makes a judgement:

| Who | What it is | What it does |
| :- | :- | :- |
| The plugin | scripts, no AI | Recognises the coordinator and its workers, injects the right reminder into each prompt, and signals the coordinator when a worker finishes answering |
| A worker | a Claude, Codex or OpenCode thread | Does its brief and ends each answer with the real state and the exact question for you |
| The coordinator | a Claude, Codex or OpenCode thread | Reads the worker thread on each signal and decides whether you need to hear about it |

```text
 you ──► Coordinator ──t3_thread_launch──► Worker A (Claude)   ─┐
              ▲                            Worker B (Codex)    ─┤  end of turn
              │                            Worker C (OpenCode) ─┤
              └──────── [T3O_SIGNAL_V1] ◄───────────────────────┘  (queued, deduplicated)
 Memory thread ──every 10 min──► reads threads ──► notes + knowledge pages
```

The plugin has one implementation per provider, with the same rules (`scopeFor` in
`hooks/register.mjs` is shared):

| | Claude Code | Codex | OpenCode (V2) |
| :- | :- | :- | :- |
| Loaded by | `--plugin-dir` in the T3 Claude instance | `codex/setup.mjs install`: `t3o` MCP server + hooks in each Codex home | `opencode/setup.mjs install`: a loader in `~/.config/opencode/plugins/` |
| Reminder | mod `prompt.submit` | `UserPromptSubmit` hook (`mcp_tool` → `t3o.prompt_context`) | session hooks `prompt` + `context` |
| Signal | mod `classic.Stop` | `Stop` hook (`mcp_tool` → `t3o.turn_stop`) | session hook `experimental.idle` |
| Thread identity | `t3_thread_configure` on the thread's own T3 connection | `T3CODE_THREAD_ID`, which T3 sets for each Codex thread's stdio MCP servers | the `t3-code-…` MCP server T3 allows in each thread's OpenCode session (`T3CODE_THREAD_ID` under ACP) |
| T3 access | the thread's own T3 connection | reads: a local T3 MCP-client token issued once by setup (`~/.t3-orchestration/t3-token`); signal: `t3 thread send` when T3 refuses that token a send to a full-access coordinator | the same token and fallback as Codex |
| Coordinator guard | none needed | none needed | refuses `t3_thread_wait` in the coordinator, which must end its turn and wait for the signal |

**Provider support at a glance**

| Provider | Coordinator | Worker | Reminder | Automatic signal | Memory thread | Account selection |
| :- | :- | :- | :- | :- | :- | :- |
| Claude Code | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Codex | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| OpenCode V2 | ✅ | ✅ | ✅ | ✅ | selectable, not yet tried live | — |
| Other (Antigravity, …) | — | ✅ manual | pasted into the brief | the worker reports itself | selectable, untested | — |

**Who is who.** On every prompt the plugin identifies the current thread (see the table) and
reads its creation metadata (`t3_thread_read`). Titles, folders and prompt text are never used:

- **Coordinator**: the thread id registered for the project.
- **Worker**: a thread of the project created by an agent through MCP whose *first* message was
  sent by the coordinator. A later message from the coordinator does not count.
- **Everything else** gets nothing: threads you create yourself, other projects, subagents,
  archived threads, the memory thread and the setup thread.

**End of turn.** When a worker finishes answering (the `Stop` event in Claude Code and Codex, `experimental.idle` in OpenCode), the plugin queues
one short `[T3O_SIGNAL_V1]` line to the coordinator with the worker's title and link, never its answer. It has
to happen at `Stop`: by `turn.complete`, T3 has closed the run and refuses the call
(`parent_not_active`). Interrupted turns, subagents and the coordinator itself send nothing, so
there is no automatic loop.

**Several accounts.** Give each Claude account its own T3 Claude instance (a separate
`CLAUDE_CONFIG_DIR`, same `--plugin-dir`), and each Codex account its own T3 Codex instance (a
separate `shadowHomePath` or `homePath`). `scripts/accounts.mjs` reads them from T3's settings,
asks each one for its plan usage (Claude Agent SDK for Claude, `codex app-server`'s
`account/rateLimits/read` for Codex; no prompt sent, no usage spent) and recommends, per provider,
the emptiest account that can still work, so quota left before a reset is used instead of lost. The coordinator runs it before each launch. It switches accounts between
threads, not inside a running thread, and it does not proxy or share credentials.

**Memory.** A memory thread runs on a T3 schedule (every 10 minutes by default). Each pass reads
the project's changed threads, records sourced notes with `scripts/memory.py` (SQLite, idempotent
notes, `supersedes` for corrections, revision-checked state) and maintains knowledge pages in a
library folder. It never messages other threads. It needs no plugin, so any T3 instance can run it:
it uses T3's own tools in its thread (`schedule_task`, `t3_thread_list`, `t3_thread_read`, under a
`t3-code-…` prefix in OpenCode), `python3` in its shell, and file access to the plugin folder and
the library without permission prompts, since passes run unattended. Claude and Codex have run it
live; OpenCode and others such as Antigravity can be picked but are not yet tried. On a provider
without `schedule_task`, the thread says so and passes run only when you ask in it. The coordinator is told in its
reminder to read `MEMORY.md` and search the notes before briefing a topic, and to pass only the
notes that apply to the worker; workers never read the library themselves.

**Project rules and decisions.** Some of what the user tells the coordinator is a lasting rule or
decision of the project being worked on ("from now on we use pnpm", "billing is monthly because…").
With a `repoPath` set for the project, the coordinator proposes such a sentence with
`scripts/rules.py`, asks the user once in one line, and on yes saves it in that repository:
rules in a managed block of `AGENTS.md` (40 lines at most, so it stays cheap to load; `CLAUDE.md`
imports it, so Claude, Codex and OpenCode all read it), decisions as short files in
`docs/decisions/` with the paths they concern. It commits only those files on the checked-out
branch and never pushes. Before writing, it looks for the same or similar entries, so a rule is
replaced (and kept in history) rather than duplicated. Before briefing a worker, the coordinator
adds the decisions whose scope matches the brief's files. The memory thread proposes what the
coordinator missed; it lands in a queue, and the coordinator's reminder says when candidates wait.
Search is plain BM25 over the repository files, with no index and no vector database.

## Install

Requirements: T3 Code with its built-in `t3-code` MCP server, Node.js 22+, Python 3.9+ for memory.
For Claude: Claude Code with mods (tested on 2.1.312). For Codex: a Codex build with `mcp_tool`
hooks and T3's `t3` CLI on the PATH. For OpenCode: OpenCode V2 (tested on 2.4.5) and T3's `t3` CLI.

1. Clone the repository and install the `t3o` command (the clone stays the plugin's home, so
   keep it where it is):

   ```bash
   git clone https://github.com/caglar09/t3-orchestration.git ~/t3-orchestration
   cd ~/t3-orchestration && npm install && npm link
   t3o doctor
   ```

   `t3o doctor` lists what is set up and the command that fixes each missing piece. Without
   `npm link`, `alias t3o='node ~/t3-orchestration/bin/t3o.mjs'` works the same.

2. Load it for the providers you use: `t3o install` (or `t3o install claude|codex|opencode`)
   does what the steps below describe, asks before it changes T3's settings, and keeps a backup
   (`settings.json.t3o-backup`). By hand:
   - **Claude:** in T3 Code's settings, add `--plugin-dir /Users/you/t3-orchestration` to the launch
     arguments of your Claude provider. Use the absolute path: `~` may not be expanded.
   - **Codex:** with T3 Code running, run

     ```bash
     node ~/t3-orchestration/codex/setup.mjs install
     node ~/t3-orchestration/codex/setup.mjs status
     ```

     then trust the two `t3o` hooks once in Codex (Settings > Hooks, or `/hooks`).
   - **OpenCode:** with T3 Code running, run

     ```bash
     node ~/t3-orchestration/opencode/setup.mjs install
     node ~/t3-orchestration/opencode/setup.mjs status
     ```

     then restart T3 Code so its OpenCode server loads the plugin. Setup writes
     `~/.config/opencode/plugins/t3-orchestration.js` (your `opencode.json`/`.jsonc` is not touched)
     and issues the T3 token if the Codex setup has not. `~/.t3-orchestration/opencode.log` shows
     whether the plugin loaded, which T3 thread each session is and each signal.
3. In your project's folder, run `t3o init`. It finds the folder's T3 project, asks for a
   project name, the project's rules, whether to enable memory, which instance runs the
   coordinator (Claude or Codex) and the memory thread (any enabled instance, including OpenCode
   and Antigravity), and the model of each (T3 needs one). Instances and models
   are pick lists (arrow keys, Enter): the instances come from T3's settings, the models from T3
   (`orchestrator_capabilities`, else `~/.t3/userdata/model-manifest.json`), with the model T3
   last used on that instance marked. When T3 lists no model for an instance, you type the name
   shown in T3's model picker. With memory on, it also asks for the memory thread's permission
   level, as T3 names them: **Full access** (the default: passes run unattended, without
   prompts), Auto, Auto-accept edits or Supervised (`--memory-access full-access`, `auto`,
   `auto-accept-edits`, `supervised`). The CLI's T3 token can only open Supervised threads, so for
   the other levels it starts the memory thread with `t3 thread start`; when that cannot give the
   level you chose, it says so, and you pick it in the thread's permission picker in T3 Code.
   The coordinator's level is not changed. For a memory thread that already exists, open it in T3
   Code and pick the level in the same picker. Then it creates the coordinator thread, the
   reminders, the memory thread and the
   config entry. Without a terminal, pass the answers as flags, for example
   `t3o init --yes --coordinator <instance> --coordinator-model <model> --memory
   --memory-provider <instance> --memory-model <model> --memory-access <level>`. Without the command, or if T3 refuses to create the thread, open a new Claude or
   Codex thread in your project and run setup: `/t3-orchestration:setup` in
   Claude, or ask either one *"Read ~/t3-orchestration/skills/setup/SKILL.md and follow it"*. It
   asks for a project name, the project's rules, the coordinator's provider and whether to enable
   memory, then creates the coordinator, the reminders, the config and the memory thread with its
   schedule. To run the coordinator on OpenCode, switch its thread to an OpenCode model in T3
   afterwards; the plugin recognises it by thread id.

Your configuration lives in `~/.t3-orchestration/`, outside the repository. To update, run
`t3o self-update`: it pulls the clone, reinstalls what changed, then shows the reminder changes
and asks before applying them. `t3o upgrade` brings reminders up to the templates: inside a
project's folder it changes that project only; anywhere else it shows the changes for every
project and asks first (`--dry-run` only shows, `--yes` skips the question). `t3o projects` lists
the projects and the folder each is linked to (`t3o projects link` sets it). To add another
project, run `t3o init` in its folder. Running setup again and asking for an update still works
without the command.

## FAQ

**What is t3-orchestration?**
A free, open-source (MIT) orchestration plugin for multi-agent coordinator/worker workflows and
sourced long-term memory, for Claude Code, Codex and OpenCode threads inside T3 Code.

**How do workers notify the coordinator?**
At the end of each completed worker turn (`Stop`), the plugin sends one queued message to the
coordinator through T3's `t3_thread_send`: a Claude Code mod for Claude workers, a Codex
`mcp_tool` hook for Codex workers, an OpenCode plugin for OpenCode workers. The coordinator then reads the worker's conversation itself.

**Will it touch threads I create myself?**
No. A thread only becomes a worker when its very first message was sent by the coordinator
through MCP. Manual threads receive no reminder and emit no signal, on both providers.

**Why does Codex need a token?**
Codex hooks cannot run logic on the thread's own T3 connection, so the `t3o` server reads T3
with a local MCP-client session that setup issues once with T3's own CLI
(`t3 auth session issue --subject mcp-client`), stored with mode 0600. It never leaves your
machine. The thread's identity still comes from T3 (`T3CODE_THREAD_ID`), not from the model.

**Does it work with OpenCode?**
Yes, with OpenCode V2 (2.x). With T3 Code running, run
`node ~/t3-orchestration/opencode/setup.mjs install`, then restart T3 Code. It writes a one-line
loader to `~/.config/opencode/plugins/t3-orchestration.js`, which OpenCode discovers by itself
(no edit of `opencode.json` or `.jsonc`), and issues the local T3 token if the Codex setup has
not already. Under T3's OpenCode provider, one shared `opencode serve` runs every thread; the
plugin finds a session's T3 thread from the per-thread MCP server T3 allows in that session
(`t3-code-<hash or sanitized thread id>`). Under ACP it reads `T3CODE_THREAD_ID`. It injects the role
reminder through the `prompt` and `context` session hooks and signals at `experimental.idle`,
which runs just before a completed turn goes idle (not after an interruption or a failure).
Subagent sessions get nothing. `~/.t3-orchestration/opencode.log` records whether the plugin
loaded, which T3 thread each session is, its idle signals and which T3 tools the model sees.
`experimental.idle` is experimental in OpenCode and may change.

**Does it work with other agents?**
Workers on another provider, such as Antigravity (Gemini), get no reminder and no
automatic signal. The coordinator starts their launch message with `worker-manual.md`, a reminder
that asks them to send their own short report with `t3_thread_send`, ending with
`[T3O_SIGNAL_V1]`. That depends on the model following it. Projects set up before it existed get
the file with `t3o upgrade` (or `node scripts/upgrade-reminders.mjs`).

For Antigravity, `t3o probe antigravity install` (or `node scripts/antigravity-probe.mjs install`) adds a diagnostic to
`~/.gemini/config/hooks.json`. It sends nothing: it only records in
`~/.t3-orchestration/antigravity-probe.jsonl` whether agy's `SessionStart` and `Stop` hooks fire
under T3 and what they receive, to decide whether an automatic signal is possible.
`status` shows the records and `uninstall` removes it.

**Does it need an API key or send data anywhere?**
No. Everything uses your existing local logins and T3's local server. Signals contain the
worker's title and link, never its answer.

## Layout

```text
.claude-plugin/plugin.json   Claude Code plugin manifest
bin/t3o.mjs                  The `t3o` command (npm link puts it on the PATH)
cli/                         t3o commands: doctor, install, init, upgrade, projects, self-update, pass-through
hooks/register.mjs           Claude mod: role detection, reminder injection, end-of-turn signal
codex/server.mjs             Codex `t3o` stdio MCP server (hook endpoints)
codex/hooks.mjs              Codex role detection and end-of-turn signal (same rules as the mod)
codex/t3-client.mjs          Minimal client for T3's local MCP endpoint
codex/setup.mjs              Codex install / status / uninstall
opencode/plugin.mjs          OpenCode V2 plugin: reminder and end-of-turn signal (reuses codex/hooks.mjs)
opencode/setup.mjs           OpenCode install / status / uninstall (plugins/ loader + T3 token)
skills/setup/                Install, add a project, update, uninstall (Claude or Codex)
skills/orchestrate/          Coordinator and worker rules
skills/memory/               Incremental memory pass
scripts/memory.py            SQLite notes and collection state
scripts/rules.py             Project rules (AGENTS.md block) and decisions (docs/decisions/) in the target repo
scripts/accounts.mjs         Claude and Codex account usage check and selection
scripts/upgrade-reminders.mjs Brings existing reminders up to the templates (memory and rules items, worker-manual.md)
scripts/antigravity-probe.mjs Diagnostic: records whether Antigravity's hooks fire under T3
templates/                   Reminders and library templates
config.example.json          Shape of ~/.t3-orchestration/config.json
llms.txt                     Summary for AI assistants and search engines
```

## Limits

- **The coordinator is an AI.** The plugin guarantees it is told, not that it judges well: it may
  report something minor or miss a question.
- **Best effort.** If T3 is unreachable or slower than 5 seconds, the prompt goes through without a
  reminder and no signal is sent. There are no retries; a crashed process can lose a signal.
- **Failed turns.** A turn that ends on an API error or a rate limit fires `StopFailure`, not
  `Stop`, so it sends no signal: check a worker that seems silent.
- **Codex: built on current sources.** The Codex side follows T3's and Codex's sources (December
  2026): T3 passes `T3CODE_THREAD_ID` to Codex's stdio MCP servers, Codex `mcp_tool` hooks call
  them, and T3's `/mcp` accepts `mcp-client` sessions. It is unit-tested and in live use in T3 Code
  as coordinator and as worker (December 2026); if a later T3 or Codex release changes these, it may
  break. `node codex/setup.mjs status` checks the T3 side.
- **Codex: first prompt of a thread.** A `mcp_tool` hook needs the `t3o` server already started;
  if Codex is still starting it, that one prompt goes without a reminder.
- **Codex: token.** The hooks' T3 token is issued for a year where T3 allows it; when it expires
  or T3's data is reset, run `node codex/setup.mjs install` again.
- **Claude: managed organisations.** The signal uses a settings-hook event (`classic.Stop`). Where Claude
  Code's built-in mod guard loads (managed settings, or a Team or Enterprise login), such hooks
  in a mod you install do not run: reminders still work, signals do not.
- **T3 tool names.** The plugin relies on the `t3-code` MCP tools listed in
  `skills/setup/SKILL.md`, as available in T3 Code in October 2026. If T3 renames them, the
  plugin stays silent.
- **Account usage** comes from the Claude Agent SDK's experimental usage API (the one T3 uses for
  its own usage panel) and from `codex app-server`'s rate-limit read. If either changes, the
  script reports usage as unknown and the coordinator keeps its default account.
- Threads already running load the plugin only after a restart.

## Development

```bash
npm install
node --test hooks/*.test.mjs scripts/*.test.mjs codex/test/*.test.mjs opencode/test/*.test.mjs cli/test/*.test.mjs
python3 scripts/test_memory.py
python3 scripts/test_rules.py
claude plugin validate .
```

Issues and pull requests are welcome.

## License

[MIT](LICENSE) © sanztheo (Codex support in fork `caglar09/t3-orchestration`)

<!-- Keywords: Claude Code plugin, Claude Code mod, T3 Code, t3code, Codex, Codex hooks,
multi-agent orchestration, AI coding agents, coordinator worker pattern, agent orchestration,
agentic workflow, parallel agents, long-term memory for AI agents, MCP, Model Context Protocol,
Anthropic Claude, OpenAI Codex -->
