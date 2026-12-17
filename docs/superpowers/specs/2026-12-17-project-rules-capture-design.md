# Project rules and decisions capture — design

Status: approved design, implemented (see the plan's implementation notes). Date: 2026-12-17. Decisions confirmed by the user on 2026-12-17 (see the last section).

## Özet (TR)

Koordinatöre yazdığın mesajların bir kısmı aslında üzerinde çalışılan projenin kalıcı kuralı ya da
kritik bir kararı. Bu tasarım, t3-orchestration'ın bunları yakalamasını, sana tek satırda sormasını
ve onaylarsan **hedef projenin kendi deposuna** yazmasını tarif ediyor: kurallar `AGENTS.md`
içindeki yönetilen bir bloğa (en fazla 40 satır, her ajan her turda okur), kararlar
`docs/decisions/` altına kapsamlı (hangi dosyaları ilgilendirdiği yazılı) kısa dosyalar olarak.
Yakalamayı ek bir model değil, mesajı zaten okuyan koordinatör yapar; kaçanları mevcut bellek
(memory) geçişi bir kuyruğa ekler. Tekrar, yazmadan önce benzerleri arayarak; geri çağırma da
yalnızca kapsamı eşleşen kararları brief'e koyarak çözülür. İlk sürümde vektör veritabanı yok.

## Problem

The user talks to the coordinator in plain language: requests, bug reports, choices. Some of
those sentences are not about the current task at all. "Never call the payment API from the
client", "we use pnpm, not npm", "dates are stored in UTC and shown in Europe/Istanbul" are rules
or decisions of the **target project** (the repository being orchestrated). Today they live only
in the thread where they were said. The memory thread records some of them, but in
`~/.t3-orchestration/projects/<name>/library`, which only the coordinator reads; agents that work
in the repository without t3-orchestration, and new contributors, never see them. The user forgets
to ask an agent to "write this down as a rule".

Goal: catch these statements, confirm them with the user, and keep them **in the target
repository**, where Claude, Codex and OpenCode all read them, without paying for it on every
prompt and without the file turning into an unreadable pile at 200 entries.

Non-goals (v1): automatic saving without asking; capturing rules about t3-orchestration itself
(the existing memory covers that); semantic (vector) search; per-tool-call injection of decisions.

## What the code allows (and where this differs from the chat proposal)

The direction agreed in the chat was: classify after each coordinator turn with a cheap model,
ask before saving, rules in `AGENTS.md`, decisions in `docs/decisions/` with scope frontmatter
injected when a worker touches matching files, dedupe at write time, SQLite FTS first and
`sqlite-vec` later. Reading the plugin changed four points:

1. **No model in the hooks.** `hooks/register.mjs` (Claude mod), `codex/hooks.mjs` (Codex
   `mcp_tool` hooks) and `opencode/plugin.mjs` are scripts. They identify the thread and inject a
   file; they cannot classify text. A separate cheap-model call would need an API key, which the
   project refuses ("no API key, no telemetry"). **So the coordinator itself detects rules**: it
   already reads every user message, and a 6-line reminder item costs about 150 tokens per turn
   and no extra call. The **memory thread**, which already reads the coordinator and the workers
   every 10 minutes and already sorts decisions from one-off go-aheads, is the safety net for
   what the coordinator missed, including decisions the user made directly in a worker thread.
2. **The memory thread never messages the coordinator** (memory skill). It will not start now:
   it appends candidates to a queue file, and the coordinator's prompt hook adds one line
   ("2 rule candidates are waiting") only while the queue has unasked items.
3. **Hooks cannot see which files a worker touches on every provider.** Claude has tool hooks,
   Codex and OpenCode differ, and the plugin uses none of them today. Decisions reach workers
   through the **coordinator's brief** instead (it already puts the memory notes that apply
   there), using a deterministic `match --paths` lookup on scope globs, and through a one-line
   pointer in `AGENTS.md` that any agent can follow. Per-tool injection is a later option.
4. **No persistent index.** The repository files are the source of truth: people edit them,
   branches switch, pulls change them. A SQLite FTS index beside them would go stale. At a few
   hundred entries, reading the files and scoring them in memory (BM25) takes milliseconds, so
   every search reads the current files. Vectors stay the upgrade path, with a measured trigger
   (see Recall).

Also: Claude Code reads `CLAUDE.md`, not `AGENTS.md`; Codex and OpenCode read `AGENTS.md`. The
writer makes sure `CLAUDE.md` imports `AGENTS.md` (`@AGENTS.md`) so all three read one block.

## Concepts

- **Rule**: holds for the whole project, short, always/never. Must be in every agent's context.
  Example: "R-004: Never commit generated files under `dist/`."
- **Decision**: a choice between options with its reason, usually about a part of the code.
  Looked up when that part is touched. Example: "D-0012: Billing uses monthly invoices, not
  usage-based, because the payment provider charges per invoice. Scope: `src/billing/**`."
- **Candidate**: a statement proposed as a rule or decision, waiting for the user's answer.
- **One-off**: an instruction for the current task ("make this button blue"). Never saved.

The test the coordinator applies (same as the memory skill's): would an agent starting on this
project next month act differently thanks to it? If not, it is a one-off.

## Storage in the target repository

### `AGENTS.md` managed block

```markdown
<!-- t3o:rules:start — managed by t3-orchestration (scripts/rules.py). Keep the ids. -->
## Project rules

- R-001: Never call the payment API from the client; go through `api/payments`. (D-0004)
- R-002: Use pnpm; never commit a package-lock.json.

Decisions: `docs/decisions/README.md`. Before changing files, read the decisions whose scope
matches them.
<!-- t3o:rules:end -->
```

- Text outside the markers is never touched. Without markers, the block is appended at the end.
- At most `maxRules` rule lines (default 40). Accepting one more fails with a clear error; the
  coordinator then offers to demote a rule to a decision or merge two.
- A replaced rule leaves the block and is appended to `docs/decisions/RULES-HISTORY.md`
  (`R-003 → replaced by R-009 on 2026-12-17: <old text>`), so it is kept but never loaded.
- `CLAUDE.md`: if it exists and has no `@AGENTS.md` line, the writer adds one; if it does not
  exist, the writer creates it with that line only.

### `docs/decisions/`

One file per decision, `NNNN-slug.md`:

```markdown
---
id: D-0012
title: Billing uses monthly invoices
status: active
date: 2026-12-17
scope: [src/billing/**, docs/billing.md]
tags: [billing, payments]
source: t3-thread://v1/<threadId>#12
supersedes: D-0007
---
Monthly invoices, not usage-based billing.

Why: the payment provider charges per invoice; usage-based billing would multiply fees.
```

- `status` is `active` or `superseded`; a superseded file gains `superseded_by: D-00NN` and
  stays. Nothing is deleted.
- `scope` is a list of repository-relative globs (`**` allowed). Empty scope means "no automatic
  match": the decision is found by search only.
- `README.md` in that folder is generated: one line per active decision (id, title, scope), then
  the superseded ones in a short list. It is for people and for agents outside t3-orchestration;
  t3-orchestration itself never loads it whole.
- Frontmatter is a small YAML subset written and parsed by the script (no PyYAML): scalars and
  inline lists. A hand-edited file outside that subset is reported by `lint`, not rewritten.

Paths (`AGENTS.md`, `docs/decisions`) and `maxRules` are configurable per project.

## The queue (outside the repository)

`~/.t3-orchestration/projects/<name>/rule-candidates.json`, written atomically under a lock:

```json
{ "version": 1, "candidates": [
  { "id": "c-7f3a", "kind": "rule", "text": "...", "reason": "...", "scope": [], "tags": [],
    "source": "t3-thread://v1/...#5", "origin": "coordinator", "status": "pending",
    "askedAt": null, "fingerprint": "sha256 of normalized text",
    "similar": [{ "id": "R-002", "score": 7.1, "text": "..." }] }
] }
```

`status`: `pending`, `accepted` (with the written id), `rejected`. Rejected fingerprints stay, so
the memory pass does not propose the same sentence again. It lives outside the repository because
it holds unconfirmed text and user quotes that should not be committed.

## Flow

1. **Detect.** The coordinator's reminder tells it: when the user states something that should
   hold beyond the current task (always/never, "from now on", a choice with a reason), run
   `rules.py propose` with a rewritten one-sentence rule or decision, the reason and the message
   link. One-offs are never proposed.
2. **Dedupe.** `propose` refuses an exact duplicate (same normalized text as an active entry, a
   pending candidate or a rejected one) and returns the closest existing entries (top 3 by BM25
   over rules, active decisions and pending candidates).
3. **Ask.** At the end of its reply, the coordinator asks once, in one line: "Should I save this
   as a project rule: '…'?" If `similar` holds a likely conflict or duplicate, the line says so:
   "This replaces R-002 ('…'). Should I?" Then `rules.py asked <id>`.
4. **Save on yes.** `rules.py accept <id> [--as rule|decision] [--supersedes ID]` writes the
   block or the file, regenerates the index, and commits only those paths (see Git). On no,
   `reject <id>`. On "later", the candidate stays pending and asked; it is not raised again until
   the user asks ("what rules are waiting?" → `pending`).
5. **Safety net.** The memory pass, when it records a decision note that binds the target project
   (not one about how to orchestrate), also runs `propose --origin memory` with the note's
   source. The coordinator's hook shows `N rule candidates are waiting` while unasked ones exist;
   the coordinator asks about them at the end of its next reply.
6. **Recall.** Before launching or messaging a worker, the coordinator runs
   `rules.py match --paths <files or folders in the brief>` and, for a topic without paths,
   `search "<keywords>"`, and puts at most 5 decisions in the brief (id, title, file path). Rules
   need nothing: the agents read `AGENTS.md` themselves.

Workers never write the block or `docs/decisions/` themselves; they state decisions and reasons
in their answers (already in the orchestrate skill), where the memory pass finds them.

## Scale: token cost, duplication, retention, recall

**Token cost.**
- Always paid: the rules block, ≤ 40 lines ≈ 600–900 tokens per thread, in the system context
  that providers cache. The cap is the guarantee: the 41st rule is refused, not appended.
- Coordinator: ~150 tokens of reminder per turn; one extra line only while candidates wait.
- Decisions: zero unless matched; at most 5 titles plus paths in a brief (~100 tokens). The full
  index is never loaded by t3-orchestration.
- Detection: no extra model call. The memory pass adds one `propose` call per candidate it finds.

**Duplication.** Three layers: exact fingerprint refusal (normalized text: Unicode NFKD,
casefold, Turkish dotted/dotless i folded, punctuation and spaces collapsed); top-3 similar entries
shown to the model before it asks; and the user's own eye on the one-line question. A paraphrase
that slips through costs one extra question, not a silent duplicate.

**Retention.** Nothing is deleted. Replaced rules go to `RULES-HISTORY.md`, replaced decisions
stay as `superseded` with a link to their successor, and git keeps every version. Only active
entries are matched or searched by default (`search --all` includes the rest).

**Recall.** Scope matching is exact and cheap, so the decisions about the files a worker touches
are found whatever their wording. Search (BM25) covers topics without paths. Vector search is
added only when measured: the plan ships a recall fixture (paraphrased Turkish and English
queries with expected hits). If top-3 recall on it falls below 90% once real projects pass ~150
entries, add `sqlite-vec` embeddings as a second ranker. Cross-language paraphrases (a Turkish
question for an English rule) are the most likely miss; keeping one language per repository
avoids most of it, which is why saved rules and decisions are written in English (decision 3).

## Git

`accept` commits only the files it wrote (`git commit --only -- <paths>`) with the message
`docs(rules): add R-004` or `docs(decisions): add D-0012`, and never pushes. It refuses, changing
nothing, when the repository is mid-merge or mid-rebase, or when one of those files has unrelated
uncommitted changes. It commits on whatever branch the checkout is on (decision 1) and never pushes (decision 2).

## Configuration

New optional fields per project in `~/.t3-orchestration/config.json`:

```json
{ "repoPath": "/abs/path/to/target/repo",
  "capture": { "rulesFile": "AGENTS.md", "decisionsDir": "docs/decisions",
               "maxRules": 40, "commit": "current-branch" } }
```

Without `repoPath`, capture is off: the reminder item is not added and `rules.py` explains how to
enable it. Existing projects get the item through `scripts/upgrade-reminders.mjs` once `repoPath`
is set. Setup asks for the path (default: the T3 project's folder).

## Components

| Component | Change |
| :- | :- |
| `scripts/rules.py` (new) | Repository files, queue, dedupe, search, match, accept, lint. Python stdlib, like `memory.py`. |
| `hooks/register.mjs` | `pendingRulesLine()` shared helper; the Claude mod appends it to the coordinator reminder. |
| `codex/hooks.mjs` | `promptContext` appends the same line (OpenCode reuses it). |
| `templates/coordinator.md` | New item "Project rules and decisions". |
| `scripts/upgrade-reminders.mjs` | Adds that item to projects with `repoPath`. |
| `skills/orchestrate/SKILL.md` | Detection test, ask wording, recall before briefs, workers never edit the block. |
| `skills/memory/SKILL.md` | Propose project-binding decisions as candidates. |
| `skills/setup/SKILL.md`, `config.example.json`, `README.md`, `llms.txt` | `repoPath`, `capture`, docs. |

## Failure modes

- No `repoPath`, repo missing, or not a git repository: `rules.py` exits with a message; the
  coordinator tells the user once and goes on with the task.
- Queue file unreadable: the hook adds nothing (fail open, as today).
- Two coordinators or a memory pass writing at once: one lock per project around the queue and
  the repository writes; ids are taken under the lock (`max + 1`).
- Hand edits that break the block or frontmatter: `lint` reports them; writers refuse to rewrite a
  block they cannot parse, instead of dropping lines.

## Decisions (confirmed by the user, 2026-12-17)

1. **Commit target:** `accept` commits on the branch the repository's checkout is on
   (`capture.commit: "current-branch"`); `"none"` leaves the files uncommitted.
2. **Pushing:** never automatic. Pushing stays with the user.
3. **Language of saved rules:** rules and decisions are written in English, whatever language the
   user spoke; the `source` link keeps their original words.
4. **Repositories:** one `repoPath` per T3 project in v1.
5. **`CLAUDE.md`:** the writer adds an `@AGENTS.md` line to `CLAUDE.md`, or creates the file with
   that line when it does not exist.
6. **Auto mode (later, not v1):** once trusted, decisions may be saved without asking; rules are
   always asked about.
