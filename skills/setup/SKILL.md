---
name: setup
description: In T3 Code only, install, configure, update or remove t3-orchestration for a project, from a Claude or a Codex thread. Use when the user asks to set up orchestration on a project, add another project, update the plugin, or uninstall it.
---

# Set up t3-orchestration

Run this from a Claude or Codex thread in T3 Code, inside the project to orchestrate. Show the
user each change before making it, and ask only for the decisions listed below. The plugin
directory (`<plugin root>` below) is `${CLAUDE_PLUGIN_ROOT}` in Claude Code. If that text was not
replaced by a path (Codex, or a Claude thread asked to read this file), use the directory that
contains `skills/setup/SKILL.md` instead.

Requirements: T3 Code with its `t3-code` MCP server exposing `t3_thread_configure`,
`t3_thread_read`, `t3_thread_launch`, `t3_thread_send`, `t3_project_list` and `schedule_task`;
Node.js 22+; Python 3.9+ for memory. For Claude: Claude Code with mods (tested on 2.1.312). For
Codex: a Codex build with `mcp_tool` hooks, and T3's `t3` CLI on the PATH. If something is
missing, stop and report it instead of working around it.

The coordinator and the workers can each be Claude or Codex: set up both providers when the user
uses both. Roles never depend on the provider.

All user state lives in `~/.t3-orchestration/`, never in the plugin directory, so updates never
touch it:

```text
~/.t3-orchestration/
├── config.json                  # every orchestrated project
├── t3-token                     # Codex only: local T3 MCP token used by the Codex hooks (0600)
└── projects/<name>/
    ├── coordinator.md           # injected into the coordinator's prompts
    ├── worker.md                # injected into its workers' prompts
    ├── worker-manual.md         # pasted by the coordinator into workers on other providers
    └── library/                 # optional long-term memory
```

## 1. Load the plugin in T3

### Claude

Skip this when this skill was invoked as `/t3-orchestration:setup`: the plugin is loaded.

Otherwise the T3 Claude provider must start Claude Code with `--plugin-dir <plugin root>`.
Prefer letting the user add it to the launch arguments of their Claude provider instance in T3
Code's settings. If they ask you to do it: T3 stores it in `~/.t3/userdata/settings.json`, under
`providerInstances.<id>.config.launchArgs` of an instance whose `driver` is `claudeAgent`. Back up
the file, append the flag to the existing arguments without changing anything else, and show the
diff. Only threads started afterwards load the plugin.

### Codex

Run `node "<plugin root>/codex/setup.mjs" install`. For every enabled T3 Codex instance's Codex
home (`homePath`, default `~/.codex`) it adds, between t3-orchestration markers and with a backup:

- the `t3o` stdio MCP server to `config.toml`;
- two `mcp_tool` hooks to `hooks.json`: `UserPromptSubmit` → `t3o.prompt_context` (the reminder)
  and `Stop` → `t3o.turn_stop` (the worker signal).

It then issues the local token the hooks use to read T3
(`t3 auth session issue --subject mcp-client`, scopes `orchestration:read` and
`orchestration:operate`) into `~/.t3-orchestration/t3-token`. Tell the user to trust the two
`t3o` hooks once in Codex (Settings > Hooks, or `/hooks`). Check with
`node "<plugin root>/codex/setup.mjs" status`: it must say T3 is reachable with the token.
Only Codex threads started afterwards load the server and hooks.

Both are inert in threads they do not recognise, so loading them on a provider used by other
projects is safe. If this setup thread has neither loaded yet, ask the user to open a new thread
in the project and continue there.

## 2. Collect the decisions

1. Identify this thread with `t3_thread_configure`, then its project with `t3_thread_read`.
   Confirm the T3 project with the user (`t3_project_list` if it is not this one).
2. Ask for:
   - a project `name`: lowercase letters, digits and dashes;
   - the project rules both roles must follow: repositories, guardrails (production, secrets,
     personal data), delivery process, review policy, language of replies. Keep them short: they
     are injected into every prompt;
   - whether to enable long-term memory, and how often it runs (default every 10 minutes).
   - the target repository's path for project rules and decisions (`repoPath`, default: the T3
     project's folder; it must be a git work tree). With it, the coordinator offers to save the
     user's lasting rules into that repository's `AGENTS.md` and decisions into
     `docs/decisions/`, committed on the checked-out branch and never pushed. The defaults can
     be changed with `capture` (`rulesFile`, `decisionsDir`, `maxRules` 40, `commit`
     `current-branch` or `none`). Without it, capture stays off.
   - which provider instance runs the coordinator (Claude or Codex, from `orchestrator_capabilities`
     or T3's settings), and the memory thread if enabled (any enabled instance: Claude, Codex,
     OpenCode, Antigravity, …), each with its model: T3 refuses a `modelSelection` without
     `model`. Only Claude and Codex have run the memory thread live; on another provider, say that
     it needs T3's tools, `python3` and file access outside the project folder without prompts.
   - with memory, the memory thread's permission level: `full-access` (default; its passes run
     unattended), `auto`, `auto-accept-edits` or `approval-required` (T3 calls it Supervised).
3. If `~/.t3-orchestration/config.json` already lists this `projectId` or `name`, stop and ask
   whether to replace it, instead of creating a second coordinator.

## 3. Create the coordinator

Create it idle, without a first message, so that its first turn already receives its reminder:
`t3_thread_launch` with the `projectId`, the title `Orchestration`, no `message`, and the chosen
coordinator provider and model as `modelSelection` (`{instanceId, model}`). Keep the
returned `threadId` and `link`. Suggest the user pins it.

## 4. Write the files

1. Create `~/.t3-orchestration/projects/<name>/`.
2. Fill `<plugin root>/templates/coordinator.md`, `worker.md` and `worker-manual.md`: replace
   `{{PROJECT_NAME}}`, `{{COORDINATOR_THREAD_ID}}`, `{{PLUGIN_ROOT}}` (the plugin directory),
   `{{LIBRARY_PATH}}` (the absolute library path) and `{{PROJECT_RULES}}` (a short bullet list).
   Without memory, delete the `- Project memory:` item from `coordinator.md` instead. Without a
   `repoPath`, delete the `- Project rules and decisions:` item.
   Write them under the same names in that directory. `worker-manual.md` is the reminder the
   coordinator pastes into workers on other providers (such as Antigravity), which the plugin
   cannot reach. OpenCode is covered once `node <plugin root>/opencode/setup.mjs install` was run and T3 restarted.
3. Multiple accounts (optional):
   - Claude: each account is its own T3 Claude instance with its own `homePath` (a separate
     `CLAUDE_CONFIG_DIR`, logged in with `CLAUDE_CONFIG_DIR=<dir> claude auth login`) and the same
     `--plugin-dir`. Run `npm install --prefix "<plugin root>"` once.
   - Codex: each account is its own T3 Codex instance with its own `shadowHomePath` (or
     `homePath`), logged in with `CODEX_HOME=<dir> codex login`. Run `codex/setup.mjs install`
     again after adding an instance with a new `homePath`.
   Then check `node "<plugin root>/scripts/accounts.mjs"` lists every account with its usage.
4. With memory: copy `<plugin root>/templates/library/` to `library/`, replacing
   `{{PROJECT_NAME}}`, then run
   `python3 "<plugin root>/scripts/memory.py" --library "<library path>" status`.
5. Back up `config.json` if it exists, then add this project to `projects`, keeping the others
   (see `<plugin root>/config.example.json`). `excludedThreadIds` holds this setup thread's
   id; `memoryThreadId` stays `null` until step 5; `libraryPath` is absolute, or `null`;
   `repoPath` is absolute, or left out. With a `repoPath`, run
   `python3 "<plugin root>/scripts/rules.py" --project <name> status` to check it.

## 5. Create the memory thread (optional)

A schedule runs in the thread that creates it, so the memory thread creates its own. It can run
on any enabled instance (it needs no plugin): pass the user's choice as `modelSelection`, with its `model`. Launch it with `t3_thread_launch`
in the same project, titled `Memory`, with the chosen level as `runtimeMode` and this first
message, filled in. T3 refuses a level above this setup thread's own
(`runtime_mode_escalation_denied`): then launch with no `runtimeMode` and ask the user to pick
the level in the Memory thread's permission picker.

> You are the memory thread of `<name>`. Create your own schedule with `schedule_task`:
> `schedule: {type: "interval", everyMs: <interval in ms>}`, `bindToCurrentThread: true`, title
> `<name> memory pass`, prompt `Read <plugin root>/skills/memory/SKILL.md and run one incremental pass.`
> Report the schedule id and next run time, then stop. Do not run a pass yet.
> T3's tools may carry a server prefix in your tool list (such as `t3-code-…_schedule_task`); use them under that name.
> If you have no `schedule_task` at all, say exactly "No schedule_task in this thread" and stop: passes then run only when the user asks here.

Then set `memoryThreadId` in `config.json` to the returned `threadId`. Read the memory thread to
confirm the schedule exists; report its id or the failure exactly.

## 6. Check it end to end

Give the user this check and the links:

1. In the coordinator, send any request. Its context contains `[T3O_COORDINATOR_V1]`.
2. Ask the coordinator to open a small worker thread. The worker's context contains
   `[T3O_WORKER_V1]`, and when its turn ends the coordinator receives `[T3O_SIGNAL_V1]`.
3. In a thread the user creates manually, neither marker appears and no signal is sent.
4. With both providers set up, repeat step 2 with a worker on the other provider.
5. With a `repoPath`: tell the coordinator "from now on we always use pnpm". It asks one line
   about saving it; on yes, the repository's `AGENTS.md` has `R-001`, `CLAUDE.md` imports it, and
   one commit `docs(rules): add R-001` appears, not pushed.

Report what was created, with the exact links, and what remains unverified.

## Update

If the `t3o` command is installed (`t3o --version` works), run `t3o self-update` in a terminal
the user can see: it does steps 1 to 3 below and asks before changing any reminder. Otherwise:

1. Note the current commit (`git -C "<plugin root>" rev-parse HEAD`), then
   `git -C "<plugin root>" pull --ff-only`. Stop on any conflict or local change.
2. Show `git log` and the diff of `templates/` between the two commits. The user's reminder files
   are theirs: propose the template changes, never overwrite them. For example, a project with a
   library whose `coordinator.md` has no `- Project memory:` item should get it, filled in.
   `node "<plugin root>/scripts/upgrade-reminders.mjs"` adds the items and files that have a
   script (the memory item, `worker-manual.md`), backing up each file it changes.
3. Run `npm install --prefix "<plugin root>"` if `package.json` changed, and
   `node "<plugin root>/codex/setup.mjs" install` if Codex is set up (it is idempotent).
4. New threads load the new version; ask the user to restart the threads already running.

## Uninstall

On the user's explicit request only: delete the project's memory schedule
(`list_scheduled_tasks`, then `delete_scheduled_task`) and remove the project from `config.json`.
Remove `--plugin-dir` from the T3 launch arguments, and run
`node "<plugin root>/codex/setup.mjs" uninstall`, only when no project is left: they serve every
configured project. Ask before deleting `~/.t3-orchestration/projects/<name>/`: it holds
the memory library. Threads are kept; archiving them is the user's choice.
