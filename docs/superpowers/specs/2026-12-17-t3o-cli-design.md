# t3o command-line tool — design

Status: approved design. Date: 2026-12-17. The user accepted every default of the open questions
on 2026-12-17 (see Decisions at the end).

## Özet (TR)

Bugün t3-orchestration'ı yönetmek için klonun içinden ayrı ayrı script'ler çalıştırıyorsun
(`node scripts/upgrade-reminders.mjs`, `node codex/setup.mjs install`, ...), yeni proje açmak ise
T3 içinde bir thread'e setup skill'ini okutmak demek. Bu tasarım hepsini tek bir `t3o` komutunda
topluyor. Makineye bir kere kurulur (klondan `npm link`), sonra:

- bir proje klasörünün içindeysen `t3o upgrade` sadece o projede çalışır;
- kayıtlı bir projenin dışındaysan aynı komut kayıtlı bütün projelerde çalışır, ama önce hangi
  projelere ne yapacağını listeler ve onayını ister (`--yes` ile atlanır, `--dry-run` ile sadece
  gösterir);
- `t3o init` bulunduğun klasörü yeni proje olarak kaydeder: soruları terminalde sorar, dosyaları
  yazar, koordinatör ve memory thread'ini T3 üzerinden açar.

Klasörden projeyi bulmak için her projenin klasör yolu gerekiyor (`repoPath`). Bu alan PR #10 ile
geliyor; PR #10 ise şu an main'de değil (aşağıda). Python script'leri (`memory.py`, `rules.py`)
`t3o memory ...` ve `t3o rules ...` ile, projeyi kendisi bularak çağrılır. Yeni bağımlılık yok.

## Problem

Every maintenance step today is a separate script run from the clone, with its own arguments:

| Today | What it does | Scope |
| :- | :- | :- |
| `node scripts/upgrade-reminders.mjs` | adds missing template items to each project's reminders, writes `worker-manual.md` | always every project in `config.json` |
| `node codex/setup.mjs install\|status\|uninstall` | `t3o` MCP server + hooks in each Codex home, T3 token | machine |
| `node opencode/setup.mjs install\|status\|uninstall` | OpenCode loader + T3 token | machine |
| `--plugin-dir` in T3's Claude launch args | loads the Claude mod | machine, edited by hand or by the setup skill |
| `node scripts/accounts.mjs [claude\|codex]` | account usage and pick | machine |
| `python3 scripts/memory.py --library <path> ...` | memory notes | one project, path typed by hand |
| `python3 scripts/rules.py --project <name> ...` (PR #10) | rules and decisions | one project, name typed by hand |
| `node scripts/antigravity-probe.mjs install\|status\|uninstall` | Antigravity diagnostic | machine |
| setup skill in a T3 thread | new project: coordinator, reminders, config, memory thread | one project |
| setup skill "Update" section | `git pull`, template diff, re-run installs | machine + every project |

The user has to remember where the clone is, which script does what, and which arguments each
takes. A new project cannot be started from a terminal at all.

Goal: one `t3o` command on the PATH that runs from any folder, finds the project it is in, and
otherwise acts on all registered projects after showing what it will do.

Non-goals (v1): publishing to the npm registry; Windows (`rules.py` already uses `fcntl`);
replacing the setup skill (it stays, for users who prefer to set up from a thread); a daemon or
any background process.

## What the code allows

- **State already lives outside the clone.** `~/.t3-orchestration/` (or `$T3O_HOME`) holds
  `config.json`, `t3-token` and `projects/<name>/`. Every script reads it the same way. The CLI
  adds nothing there except new fields in `config.json`.
- **The clone is the plugin root, and paths into it are written into other tools.** Claude loads
  `--plugin-dir <clone>`, Codex's `config.toml` runs `node <clone>/codex/server.mjs`, OpenCode's
  loader imports `<clone>/opencode/plugin.mjs`, and every reminder has `{{PLUGIN_ROOT}}` filled in
  with the clone path. So the CLI must run **from the clone itself**, not from a copy: a copy in
  npm's global folder would be a second plugin root and drift. `npm link` gives exactly that:
  `t3o` on the PATH is a symlink into the clone, `git pull` updates it, and Node resolves the
  symlink so `import.meta.url` is the clone path.
- **`config.json` has no folder per project today.** A project is known by its T3 `projectId`.
  PR #10 adds `repoPath` (absolute path of the target repository, a git work tree), used by
  `rules.py`. The CLI reuses that field to map the current folder to a project. Projects set up
  before it have no `repoPath`; the CLI fills it from T3 (below) or asks.
- **The CLI can talk to T3 without a thread.** `codex/t3-client.mjs` opens an MCP session on T3's
  local endpoint (`~/.t3/userdata/server-runtime.json`) with the `mcp-client` token that the Codex
  or OpenCode setup issues (scopes `orchestration:read`, `orchestration:operate`). The hooks
  already call `t3_project_list`, `t3_thread_read`, `t3_thread_list` and `t3_thread_send` with it.
  Two things are **not verified** and are the first task of the plan: whether
  `t3_project_list` returns each project's folder, and whether T3 accepts `t3_thread_launch` from
  this token (it refuses a `t3_thread_send` to a full-access coordinator, which is why the hooks
  fall back to `t3 thread send`).
- **`upgrade-reminders.mjs` is pure enough to reuse.** `withItem`, `templateItem` and
  `workerManual` are exported and tested; only `main()` loops over every project and writes
  directly. Splitting it into "compute changes" and "apply changes" gives dry-run and per-project
  scope for free, and keeps `node scripts/upgrade-reminders.mjs` working.
- **The Python scripts are self-contained CLIs** printing JSON (`memory.py`, `rules.py`). Node can
  spawn them with `python3 -I`, as their tests do.

## PR #9 and PR #10

PR #9 (rules capture design and plan) merged into `main` at 08:49 UTC. PR #10 (its implementation)
was based on PR #9's branch and merged **into that branch** 32 seconds later, so its commits
(`scripts/rules.py`, `repoPath`, hook and template changes, 18 files) are on
`claude/project-thread-oh1mkr` and **not on `main`**. The CLI depends on `repoPath`, and should
wrap `rules.py`, so the order is:

1. Bring PR #10's work to `main` first: a PR from `claude/project-thread-oh1mkr` to `main`. That
   branch has #10's twelve commits and lacks only PR #9's merge commit, so it merges cleanly.
2. Start the CLI branch from that `main`.

If PR #10 is dropped instead, the CLI plan still works: Task 2 adds `repoPath` to `config.json`
itself, and the `t3o rules` task is skipped.

## Install and update

```bash
git clone https://github.com/caglar09/t3-orchestration.git ~/t3-orchestration
cd ~/t3-orchestration && npm install && npm link
t3o doctor
```

- `package.json` gets `"bin": { "t3o": "bin/t3o.mjs" }`, a `version` (kept equal to
  `.claude-plugin/plugin.json`'s, today `0.2.0`) and `"engines": { "node": ">=22" }`. It stays
  `private` (no registry publish).
- If `npm link` needs root (npm's global prefix is a system folder), `t3o` is also runnable as
  `node ~/t3-orchestration/bin/t3o.mjs`, and `doctor` prints the one-line alias to add to the
  shell profile. The CLI never edits shell profiles itself.
- `t3o --version` prints the package version, the clone's short commit and the clone path.
- `t3o self-update` replaces the setup skill's "Update" section:
  1. refuses if the clone has local changes or is not on a branch;
  2. `git pull --ff-only`, then prints the commit range and the files changed under `templates/`;
  3. `npm install` when `package.json` or `package-lock.json` changed;
  4. re-runs `codex install` / `opencode install` for the providers that `doctor` finds installed
     (both are idempotent and only rewrite managed blocks), never for one that is not;
  5. runs `t3o upgrade --all --dry-run` and asks whether to apply it (open question 4).

## Commands

Every command accepts `--help`. Machine commands do not take a project.

| Command | Replaces | Kind |
| :- | :- | :- |
| `t3o doctor` | `codex/setup.mjs status`, `opencode/setup.mjs status`, manual checks | machine, read-only |
| `t3o install [claude\|codex\|opencode\|all]` | `codex/setup.mjs install`, `opencode/setup.mjs install`, hand-editing `--plugin-dir` | machine |
| `t3o uninstall [claude\|codex\|opencode\|all]` | the matching `uninstall`s | machine |
| `t3o self-update` | setup skill "Update" | machine |
| `t3o accounts [claude\|codex]` | `scripts/accounts.mjs` | machine, read-only |
| `t3o probe antigravity install\|status\|uninstall` | `scripts/antigravity-probe.mjs` | machine |
| `t3o projects` | — | lists registered projects, marks the one for this folder |
| `t3o projects link [--project <name>] [--path <dir>]` | — | sets a project's `repoPath` |
| `t3o projects link --from-t3` | — | proposes `repoPath` for every unlinked project from T3's project folders, writes after one yes |
| `t3o init` | setup skill steps 2–5 | new project in this folder |
| `t3o upgrade` | `scripts/upgrade-reminders.mjs` | project scope |
| `t3o memory <memory.py args>` | `python3 scripts/memory.py --library <path> ...` | one project |
| `t3o rules <rules.py args>` | `python3 scripts/rules.py --project <name> ...` | one project |

Global flags: `--project <name>`, `--all`, `--dry-run`, `--yes`, `--json` (on `doctor`,
`projects` and `upgrade`), `--cwd <dir>` (tests and scripts; default `process.cwd()`).

### Which projects a command acts on

One function decides it for every project command, in this order:

1. `--project <name>`: that project; unknown name is an error.
2. `--all`: every registered project.
3. The current folder is inside a registered project's `repoPath` (compared after `realpath`;
   the deepest match wins, so nested repositories pick the inner one): that project.
4. Otherwise:
   - `upgrade`: every registered project, **with confirmation** (below);
   - `memory`, `rules`: error "not inside a registered project; use --project", because these act
     on one project's data and a guess is worse than a question;
   - `init`: this folder becomes the new project.

A project with no `repoPath` never matches step 3. `t3o projects` lists it as "not linked", and
`doctor` says how to link it.

### Confirmation before touching many projects

When a command would change more than one project and `--yes` is not given, the CLI first
computes every change (the same work as `--dry-run`), prints them grouped by project, and asks
`Apply to N projects? [y/N]`. Nothing is written before the answer. Without a terminal
(`stdin` not a TTY) and without `--yes`, it prints the changes and exits with code 2. A single
project in step 1 or 3 is applied without asking, as `upgrade-reminders.mjs` does today, because
every change is additive and backed up (`<file>.bak`).

### `t3o upgrade`

The reminder upgrade of today, per project and with `--dry-run`. Each change is one of:
`item-added` (with the item's marker and the file), `file-written` (`worker-manual.md`),
`skipped` (with the reason: no memory, no repoPath, missing file, already has it, differs from
template). The human output is one line per change, like today's script; `--json` prints the
list. It also reports, without changing anything, projects whose `repoPath` no longer exists.

### `t3o init`

Run in the target repository's folder. Steps, each shown before it happens:

1. Refuse when this folder already maps to a registered project (step 3 above); suggest
   `t3o upgrade`.
2. Find the T3 project for this folder with `t3_project_list` (by its folder, if T3 returns it),
   else let the user pick from the list. Refuse when that `projectId` is already registered.
3. Ask, in the terminal: project `name` (default: folder name, lowercased, `[a-z0-9-]`), the
   project rules (bullets, empty line ends), memory yes/no and interval (default 10 minutes), the
   coordinator's provider instance (from `~/.t3/userdata/settings.json` `providerInstances`;
   Claude or Codex), and the memory thread's (any enabled instance, since the memory pass needs
   T3's tools, a shell and file access, not the plugin; non-Claude/Codex picks print what they
   need and that they are untried). `repoPath` is this folder; rules capture is on when it is a git work tree.
   Each question has a flag (`--name`, `--rules-file`, `--memory/--no-memory`,
   `--memory-every`, `--coordinator <instance>`, `--coordinator-model <model>`,
   `--memory-provider <instance>`, `--memory-model <model>`) so `init` can run without questions.
   T3 refuses a `modelSelection` without `model` (live check, 2026-12-18), so each launch sends
   one: the flag, else the answer, whose default is the model T3 last used on that instance (a
   project's `defaultModelSelection` or a thread's `modelSelection`, this folder's project first).
   The memory thread on the coordinator's instance defaults to the coordinator's model. With no
   default and no terminal, `init` stops with a usage error before calling T3.
4. Create the coordinator with `t3_thread_launch` (title `Orchestration`, no message), write the
   three reminders from the templates, the library from `templates/library/` when memory is on,
   and the `config.json` entry (backup first, `excludedThreadIds: []`: there is no setup thread).
5. With memory, launch the memory thread with the same first message as the setup skill (it
   creates its own schedule, because a schedule binds to the thread that creates it), then set
   `memoryThreadId`.
6. Print the coordinator's link and the setup skill's end-to-end check.

If T3 refuses `t3_thread_launch` with the CLI's token (the open point in "What the code allows"),
`init` stops before writing anything and prints the setup skill's one-line prompt to paste into a
new T3 thread in this folder, so the user is never left with half a project. Whether to keep that
as the only path is open question 3.

### Python scripts from the CLI

`t3o memory` and `t3o rules` resolve the project, then run
`<python> -I <clone>/scripts/<script> --library <libraryPath> <args…>` (memory) or
`--project <name> <args…>` (rules), with the user's `stdin`, `stdout` and `stderr` passed
through and the child's exit code returned. `<python>` is `$T3O_PYTHON`, else `python3`.
`doctor` checks it is 3.9 or later. `t3o memory` on a project without a library is an error.

### `doctor`

Read-only, one line per check, exit 1 if any check fails: Node ≥ 22, Python ≥ 3.9, `t3` CLI on
the PATH (or `~/.local/bin/t3`), T3 running (`server-runtime.json`), the token reaches T3,
`--plugin-dir <clone>` in some enabled `claudeAgent` instance, `t3o` hooks in each Codex home
(including each instance's `shadowHomePath`, which `codex/setup.mjs` does not cover today; listed
as a warning, not changed here), the OpenCode loader, `config.json` parses, every project's
reminder folder exists, `repoPath` exists, and the clone is not behind `origin` (only with
`--online`, which runs `git fetch`).

### `install claude`

New behaviour: adds `--plugin-dir <clone>` to the launch arguments of the enabled `claudeAgent`
instances in `~/.t3/userdata/settings.json` that lack it. It shows the instances and the diff and
asks first (it edits T3's settings), backs the file up as `settings.json.t3o-backup`, and tells the
user to restart T3. `uninstall claude` removes exactly that argument, and only when
`config.json` has no project left, as the setup skill says today.

## Code layout

```text
bin/t3o.mjs              entry: #!/usr/bin/env node, calls cli/main.mjs, sets the exit code
cli/main.mjs             parseArgs (node:util), dispatch, --help, --version
cli/context.mjs          paths (T3O_HOME, T3 home, clone root), read/write config.json with backup
cli/scope.mjs            resolveProjects(): the four-step rule above
cli/confirm.mjs          confirm(): TTY prompt, --yes, non-TTY exit 2
cli/commands/*.mjs       one file per command, each exports run(args, context)
```

No dependency is added: `node:util` `parseArgs`, `node:readline/promises`,
`node:child_process`. The existing scripts keep their `node <script>` entry points; the CLI
imports their exported functions instead of spawning them, except the Python ones. Tests use
`node:test` with a temporary `T3O_HOME` and T3 home, and a fake `withT3`, as the hook tests do.

## Open questions

Each has the default the plan assumes.

1. **Install method.** `npm link` from the clone (default), or `npm install -g` from GitHub. The
   global install copies the code, so the plugin root would be a second folder that the Claude,
   Codex and OpenCode configs do not point to. Default: `npm link`.
2. **Outside a project.** `t3o upgrade` in a folder that is not a project acts on every project
   after showing the changes and asking (default), or applies without asking because every change
   is additive and backed up.
3. **`t3o init`.** The CLI asks the questions and creates the coordinator through T3 (default,
   with the paste-a-prompt fallback when T3 refuses the token), or `init` only opens a T3 setup
   thread and the setup skill asks the questions there.
4. **After `self-update`.** Show `upgrade --all --dry-run` and ask (default), or run
   `upgrade --all` automatically.
5. **Old projects without `repoPath`.** Fill it from T3's project folder after a yes (default), or
   only by hand with `t3o projects link`.
6. **Language of the CLI's messages.** English like the rest of the repository (default), or
   Turkish.

## Decisions

Confirmed by the user on 2026-12-17 ("varsayılanlar uygun"): every default above.

1. Install with `npm link` from the clone.
2. Outside a project, `t3o upgrade` acts on every project after showing the changes and asking.
3. `t3o init` asks in the terminal and creates the coordinator through T3, with the
   paste-a-prompt fallback.
4. After `self-update`, show `upgrade --all --dry-run` and ask.
5. Fill old projects' `repoPath` from T3's project folder after a yes.
6. CLI messages in English.

PR #10's work reaches `main` through PR #12 (from `claude/project-thread-oh1mkr`); the CLI branch
merges that branch, so it works whichever of the two merges first.
