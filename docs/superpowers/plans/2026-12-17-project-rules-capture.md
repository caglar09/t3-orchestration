# Project Rules and Decisions Capture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the coordinator catch lasting rules and decisions from the user's messages, confirm them in one line, and save them into the target repository (`AGENTS.md` managed block, `docs/decisions/`), with the memory pass as a safety net.

**Architecture:** One stdlib Python script, `scripts/rules.py`, owns the target repository's files, a per-project candidate queue, dedupe, search and scope matching; the repository files are the source of truth and are scored in memory on every query. The existing prompt hooks (Claude mod, Codex `t3o`, OpenCode through Codex) add one line to the coordinator's reminder while candidates wait. The coordinator and memory skills/templates tell the models when to call the script.

**Tech Stack:** Python 3.9+ stdlib (`json`, `fcntl`, `subprocess`, `unicodedata`, `math`, `re`), Node 22 ESM (`node:test`), git CLI.

**Spec:** `docs/superpowers/specs/2026-12-17-project-rules-capture-design.md`

## Global Constraints

- No new dependency: Python stdlib only, no npm package, no API key, no network call.
- Python code must run on Python 3.9 (no `match`, `X | None` only under `from __future__ import annotations`).
- Hooks fail open: an unreadable queue or config adds nothing and never blocks a prompt.
- Code, comments, docs and templates in English, like the rest of the repository. Saved rules and decisions in target repositories are written in English too (spec decision 3).
- Managed block markers, exactly: start line begins with `<!-- t3o:rules:start`, end line is `<!-- t3o:rules:end -->`.
- Ids: rules `R-001` (3+ digits), decisions `D-0001` (4+ digits), allocated as `max + 1` under the project lock.
- Defaults: `rulesFile` `AGENTS.md`, `decisionsDir` `docs/decisions`, `maxRules` 40, `commit` `current-branch` (commit on the checked-out branch, spec decision 1). One `repoPath` per project (decision 4).
- Queue: `<T3O_HOME>/projects/<name>/rule-candidates.json`, `{"version": 1, "candidates": [...]}`; `T3O_HOME` env var, else `~/.t3-orchestration` (same rule as `codex/hooks.mjs`).
- Commit messages: `docs(rules): add R-004`, `docs(rules): replace R-002 with R-009`, `docs(decisions): add D-0012`, `docs(decisions): replace D-0007 with D-0012`. Never push.
- Reminder item marker, exactly: `- Project rules and decisions:`. Pending line marker: `[T3O_RULES_PENDING]`.
- `rules.py` prints one JSON object or array on stdout and exits 1 with `Rules operation failed: <reason>` on stderr, like `memory.py`.

## Review Focus

1. **Turkish casing.** "İstanbul", "ISTANBUL" and "istanbul" (and "ı"/"i") must normalize to the same tokens and the same fingerprint, or dedupe and search silently miss. Test in Task 1.
2. **Hand-edited `AGENTS.md`.** A start marker without an end marker, or a duplicated rule id, must make every writer refuse with an error and leave the file byte-for-byte unchanged, never drop lines. Test in Task 2.
3. **Dirty or busy target repository.** `accept` while the repo is mid-rebase/merge, or while `AGENTS.md` has unrelated uncommitted edits, must change nothing (no file write, no commit) and say why. Test in Task 6.
4. **Concurrent writers.** The coordinator and the memory pass proposing at the same time must both land, with distinct ids. Test in Task 5.
5. **Corrupt or missing queue file.** The hooks must add nothing and keep the reminder; `rules.py pending` must fail with a message rather than overwrite the file with an empty queue. Tests in Tasks 5 and 8.

---

## File Structure

- Create `scripts/rules.py`: CLI and all repository/queue logic (single file, like `memory.py`; tests run it with `python3 -I`, which drops the script directory from `sys.path`, so no sibling modules).
- Create `scripts/test_rules.py`: unittest end-to-end checks through the CLI, like `scripts/test_memory.py`.
- Create `scripts/fixtures/rules-recall.json`: paraphrased TR/EN queries with expected hits and a recorded `baseline`.
- Modify `hooks/register.mjs`, `hooks/register.test.mjs`: `pendingRulesLine` and its use in `prompt.submit`.
- Modify `codex/hooks.mjs`, `codex/test/hooks.test.mjs`: the same line in `promptContext` (OpenCode reuses it).
- Modify `templates/coordinator.md`, `scripts/upgrade-reminders.mjs`, `scripts/upgrade-reminders.test.mjs`.
- Modify `skills/orchestrate/SKILL.md`, `skills/memory/SKILL.md`, `skills/setup/SKILL.md`, `config.example.json`, `README.md`, `llms.txt`.

All Python tests share a helper in `scripts/test_rules.py`:

```python
class RulesTest(unittest.TestCase):
    # setUp: temp T3O_HOME with config.json {"projects": [{"name": "demo", "projectId": "p",
    #   "coordinatorThreadId": "c", "repoPath": <temp git repo>}]}; temp repo with `git init -b main`,
    #   user.name/user.email set, one initial commit of README.md.
    def run_rules(self, *args, payload=None) -> subprocess.CompletedProcess: ...  # python3 -I rules.py --project demo ...
    def succeed(self, *args, payload=None): ...  # asserts returncode 0, returns parsed stdout
    def fail(self, *args, payload=None) -> str: ...  # asserts returncode 1, returns stderr
```

---

### Task 1: Project config, normalization and fingerprint

**Files:**
- Create: `scripts/rules.py`
- Test: `scripts/test_rules.py`

**Interfaces:**
- Produces: `config_home() -> Path`; `load_project(home: Path, name: str) -> dict` with keys `name, repo (Path), rules_file (Path), decisions_dir (Path), max_rules (int), commit (str), queue (Path), lock (Path)`; `normalize(text: str) -> str`; `fingerprint(text: str) -> str` (sha256 hex of `normalize`); `tokens(text: str) -> list[str]`; CLI `--project NAME status` → `{"repo", "rulesFile", "decisionsDir", "rules": int, "decisions": int, "pending": int}` (counts 0 until later tasks add them).

- [x] **Step 1: Write the failing tests**

```python
def test_status_reports_the_configured_paths(self):
    status = self.succeed('status')
    self.assertEqual(status['repo'], str(self.repo))
    self.assertEqual(status['rulesFile'], 'AGENTS.md')
    self.assertEqual(status['decisionsDir'], 'docs/decisions')

def test_a_project_without_repo_path_explains_how_to_enable_capture(self):
    self.write_config(repoPath=None)
    self.assertIn('repoPath', self.fail('status'))

def test_turkish_casing_normalizes_to_one_fingerprint(self):  # Review Focus 1
    out = self.succeed('normalize', 'İstanbul ISTANBUL istanbul ılık Ilık')
    self.assertEqual(out['normalized'], 'istanbul istanbul istanbul ilik ilik')
    a = self.succeed('normalize', 'Tarihler UTC saklanır.')['fingerprint']
    b = self.succeed('normalize', '  tarihler utc SAKLANIR ')['fingerprint']
    self.assertEqual(a, b)
```

`normalize TEXT` is a debug command that prints `{"normalized", "fingerprint", "tokens"}`.

- [x] **Step 2: Run to verify failure**

Run: `python3 scripts/test_rules.py -v`
Expected: FAIL (script missing).

- [x] **Step 3: Implement `load_project`, `normalize`, `fingerprint`, `tokens` and the CLI skeleton in `scripts/rules.py`**

`normalize`: replace `İ`→`i`, `I`→`i`, `ı`→`i` first (so Turkish and English casing agree), then `casefold()`, `unicodedata.normalize('NFKD')`, drop combining marks, replace every non-alphanumeric run with one space, strip. `tokens`: `normalize(text).split()` minus a short stop list (`the a an and or of to is are ve ile bir bu da de için`). Missing `repoPath`, a non-existent path, or a path that is not a git work tree (`git -C <repo> rev-parse --is-inside-work-tree`) raises `ValueError` naming `repoPath`. `capture` values override the defaults; `maxRules` must be an int 1–200 and `commit` one of `current-branch`, `none`.

- [x] **Step 4: Run to verify pass**

Run: `python3 scripts/test_rules.py -v` → PASS

- [x] **Step 5: Commit**

```bash
git add scripts/rules.py scripts/test_rules.py
git commit -m "rules: project config, normalization and fingerprint"
```

---

### Task 2: `AGENTS.md` managed block and `CLAUDE.md` import

**Files:**
- Modify: `scripts/rules.py`
- Test: `scripts/test_rules.py`

**Interfaces:**
- Consumes: `load_project` (Task 1).
- Produces: `parse_rules(text: str) -> list[dict]` (`{"id", "text", "ref"}`, `ref` is the trailing `(D-NNNN)` or `None`; raises `ValueError` on a lone marker or a duplicate id); `render_agents(text: str, rules: list[dict], decisions_dir: str) -> str` (replaces the block, or appends it with one blank line before when absent; text outside markers unchanged); `ensure_claude_import(repo: Path, rules_file: str) -> Path | None` (returns the path it wrote, or `None` when already imported); CLI `rules` → list of parsed rules.

- [x] **Step 1: Write the failing tests**

```python
def test_block_is_appended_and_outside_text_is_kept(self):
    (self.repo / 'AGENTS.md').write_text('# Team notes\n\nKeep this.\n')
    self.succeed('render-test', payload={'rules': [{'id': 'R-001', 'text': 'Use pnpm.', 'ref': None}]})
    text = (self.repo / 'AGENTS.md').read_text()
    self.assertTrue(text.startswith('# Team notes\n\nKeep this.\n'))
    self.assertIn('- R-001: Use pnpm.', text)
    self.assertIn('docs/decisions/README.md', text)
    self.assertEqual(self.succeed('rules'), [{'id': 'R-001', 'text': 'Use pnpm.', 'ref': None}])

def test_a_broken_block_is_refused_and_left_unchanged(self):  # Review Focus 2
    for broken in ['<!-- t3o:rules:start -->\n- R-001: A\n',
                   '<!-- t3o:rules:start -->\n- R-001: A\n- R-001: B\n<!-- t3o:rules:end -->\n']:
        (self.repo / 'AGENTS.md').write_text(broken)
        self.fail('render-test', payload={'rules': []})
        self.assertEqual((self.repo / 'AGENTS.md').read_text(), broken)

def test_claude_md_imports_agents_md_once(self):
    self.succeed('render-test', payload={'rules': []})
    self.assertEqual((self.repo / 'CLAUDE.md').read_text(), '@AGENTS.md\n')
    (self.repo / 'CLAUDE.md').write_text('# Claude\n')
    self.succeed('render-test', payload={'rules': []})
    self.succeed('render-test', payload={'rules': []})
    self.assertEqual((self.repo / 'CLAUDE.md').read_text().count('@AGENTS.md'), 1)
```

`render-test` is a test-only command (hidden from `--help`) that runs `render_agents` + `ensure_claude_import` on the payload's rules and writes the files; Task 6 replaces its use with `accept`.

- [x] **Step 2: Run to verify failure** — `python3 scripts/test_rules.py -v` → FAIL
- [x] **Step 3: Implement `parse_rules`, `render_agents`, `ensure_claude_import`**

Block layout exactly as in the spec ("Storage in the target repository"). Rule line regex: `^- (R-\d{3,}): (.+?)(?: \((D-\d{4,})\))?$`. Non-matching lines inside the block other than the heading, blank lines and the decisions pointer raise `ValueError`. File writes go through `write_atomic` (copy `memory.py`'s).

- [x] **Step 4: Run to verify pass** — PASS
- [x] **Step 5: Commit** — `git commit -m "rules: AGENTS.md managed block and CLAUDE.md import"`

---

### Task 3: Decision files, index and rules history

**Files:**
- Modify: `scripts/rules.py`
- Test: `scripts/test_rules.py`

**Interfaces:**
- Produces: `parse_decision(text: str) -> dict` (keys `id, title, status, date, scope (list), tags (list), source, supersedes, superseded_by, body`); `render_decision(d: dict) -> str`; `list_decisions(directory: Path) -> list[dict]` (adds `path`; skips `README.md` and `RULES-HISTORY.md`); `next_id(prefix: str, existing: list[str], width: int) -> str`; `slug(title: str) -> str` (`normalize`, spaces → `-`, max 50 chars); `write_index(directory: Path, decisions: list[dict]) -> None`; `append_history(directory: Path, line: str) -> None`; CLI `decisions [--all]`.

- [x] **Step 1: Write the failing tests**

```python
def test_decision_round_trip_and_index(self):
    d = {'id': 'D-0001', 'title': 'Billing uses monthly invoices', 'status': 'active',
         'date': '2026-12-17', 'scope': ['src/billing/**'], 'tags': ['billing'],
         'source': 't3-thread://v1/t#3', 'supersedes': None, 'superseded_by': None,
         'body': 'Monthly.\n\nWhy: fees.'}
    self.succeed('write-decision-test', payload=d)
    path = self.repo / 'docs/decisions/0001-billing-uses-monthly-invoices.md'
    self.assertTrue(path.exists())
    listed = self.succeed('decisions')
    self.assertEqual(listed[0]['scope'], ['src/billing/**'])
    index = (self.repo / 'docs/decisions/README.md').read_text()
    self.assertIn('[D-0001](0001-billing-uses-monthly-invoices.md) Billing uses monthly invoices — src/billing/**', index)

def test_next_id_skips_gaps_and_pads(self):
    self.assertEqual(self.succeed('next-id-test', payload={'prefix': 'D', 'existing': ['D-0001', 'D-0007'], 'width': 4})['id'], 'D-0008')
    self.assertEqual(self.succeed('next-id-test', payload={'prefix': 'R', 'existing': [], 'width': 3})['id'], 'R-001')

def test_frontmatter_outside_the_subset_is_reported_not_rewritten(self):
    weird = '---\nid: D-0002\nscope:\n  - a/**\n---\nBody\n'
    (self.repo / 'docs/decisions').mkdir(parents=True, exist_ok=True)
    (self.repo / 'docs/decisions/0002-x.md').write_text(weird)
    self.assertIn('0002-x.md', self.fail('decisions'))
```

Index layout: `# Decisions`, a generated-file notice, `## Active` with one line per active decision as asserted, `## Superseded` with `- D-0003 → D-0012: <title>`.

- [x] **Step 2: Run to verify failure** — FAIL
- [x] **Step 3: Implement the decision functions** (frontmatter subset: `key: value` scalars, `key: [a, b]` inline lists, `null`/empty → `None`)
- [x] **Step 4: Run to verify pass** — PASS
- [x] **Step 5: Commit** — `git commit -m "rules: decision files, generated index and rules history"`

---

### Task 4: Search (BM25) and scope matching

**Files:**
- Modify: `scripts/rules.py`
- Create: `scripts/fixtures/rules-recall.json`
- Test: `scripts/test_rules.py`

**Interfaces:**
- Consumes: `tokens` (Task 1), `parse_rules` (Task 2), `list_decisions` (Task 3).
- Produces: `entries(project: dict, include_inactive: bool) -> list[dict]` (`{"id", "kind": "rule"|"decision"|"candidate", "text", "scope"}`; decision text = title + body; pending candidates included with `kind: "candidate"`); `rank(query: str, docs: list[dict], limit: int) -> list[dict]` (adds `score`, BM25 k1=1.2 b=0.75, drops score 0); `glob_match(pattern: str, path: str) -> bool` (`**` any depth, `*` within a segment, `?` one char, repo-relative POSIX paths, a pattern ending in `/` matches everything below); CLI `search TEXT [--all] [--limit N]` (default 5), `match --paths P...` → active decisions whose scope matches any path, ordered by id, `recall FILE` → `{"top3": float, "misses": [query]}`. No stemming: Turkish suffixes ("saatiyle" vs "saati") do not match; the fixture measures that cost.

- [x] **Step 1: Write the failing tests**

```python
def test_glob_match(self):
    cases = [('src/billing/**', 'src/billing/a/b.ts', True), ('src/billing/**', 'src/billingx/a.ts', False),
             ('src/*.ts', 'src/a.ts', True), ('src/*.ts', 'src/a/b.ts', False),
             ('docs/', 'docs/x/y.md', True), ('**/*.sql', 'db/m/001.sql', True)]
    for pattern, path, expected in cases:
        self.assertEqual(self.succeed('glob-test', payload={'pattern': pattern, 'path': path})['match'], expected, pattern)

def test_match_returns_only_active_decisions_in_scope(self):
    self.add_decision('D-0001', scope=['src/billing/**'])
    self.add_decision('D-0002', scope=['src/auth/**'])
    self.add_decision('D-0003', scope=['src/billing/**'], status='superseded')
    self.assertEqual([d['id'] for d in self.succeed('match', '--paths', 'src/billing/invoice.ts')], ['D-0001'])

def test_search_finds_turkish_text_whatever_the_casing(self):  # Review Focus 1
    self.add_rule('R-001', 'Tarihler UTC olarak saklanır, İstanbul saatiyle gösterilir.')
    self.assertEqual(self.succeed('search', 'ISTANBUL utc')[0]['id'], 'R-001')

def test_recall_fixture_does_not_regress(self):
    rate, baseline = self.succeed('recall', str(FIXTURE))['top3'], json.loads(FIXTURE.read_text())['baseline']
    self.assertGreaterEqual(rate, baseline)
```

`add_rule` / `add_decision` are test helpers that write through `render-test` / `write-decision-test`. `recall FILE` loads the fixture's `entries` into a temp repo-less corpus and prints `{"top3": <fraction>, "misses": [...]}`.

- [x] **Step 2: Run to verify failure** — FAIL
- [x] **Step 3: Implement `entries`, `rank`, `glob_match` and the commands; write the fixture**

Fixture: 30 entries (rules and decisions, Turkish and English) and 30 queries, each with its expected id; about a third are same-language paraphrases and a fifth cross-language. Run `recall` once and set `baseline` to the measured `top3` rounded down to 2 decimals. Write the measured value in the commit message.

- [x] **Step 4: Run to verify pass** — PASS
- [x] **Step 5: Commit** — `git commit -m "rules: BM25 search, scope matching, recall fixture (top3 = <measured>)"`

---

### Task 5: Candidate queue: propose, pending, asked, reject

**Files:**
- Modify: `scripts/rules.py`
- Test: `scripts/test_rules.py`

**Interfaces:**
- Consumes: `fingerprint`, `rank`, `entries`.
- Produces: `locked(project)` context manager (`fcntl.flock` on `project['lock']` = `<T3O_HOME>/projects/<name>/rules.lock`); `load_queue(path: Path) -> dict` (missing file → empty queue; unparseable → `ValueError`, file untouched); `save_queue(path, queue)` (atomic); CLI:
  - `propose` stdin `{"kind": "rule"|"decision", "text", "reason"?, "scope"?: [], "tags"?: [], "source", "origin": "coordinator"|"memory"}` → `{"id": "c-<8 hex>", "status": "pending", "similar": [top 3 of rank over entries]}` or, for an exact duplicate, exit 1 naming the existing id (`R-…`, `D-…`, `c-…`, or `rejected c-…`). `source` must start with `t3-thread://v1/`, `https://` or `file://`; `text` ≤ 300 chars, one line for a rule.
  - `pending` → candidates with `status == "pending"`, oldest first.
  - `asked ID...` → sets `askedAt` (ISO UTC) on each; `{"asked": n}`.
  - `reject ID` → `status: "rejected"`.

- [x] **Step 1: Write the failing tests**

```python
def test_propose_returns_similar_entries_and_refuses_exact_duplicates(self):
    self.add_rule('R-001', 'Use pnpm, never npm.')
    out = self.succeed('propose', payload=self.candidate(text='We use pnpm for every install.'))
    self.assertEqual(out['similar'][0]['id'], 'R-001')
    self.assertIn('R-001', self.fail('propose', payload=self.candidate(text='use PNPM, never npm')))

def test_a_rejected_sentence_is_not_proposed_again(self):
    cid = self.succeed('propose', payload=self.candidate())['id']
    self.succeed('reject', cid)
    self.assertIn('rejected ' + cid, self.fail('propose', payload=self.candidate(origin='memory')))

def test_asked_candidates_stay_pending(self):
    cid = self.succeed('propose', payload=self.candidate())['id']
    self.succeed('asked', cid)
    self.assertIsNotNone(self.succeed('pending')[0]['askedAt'])

def test_concurrent_proposals_all_land(self):  # Review Focus 4
    procs = [self.spawn_rules('propose', payload=self.candidate(text=f'Rule number {i}')) for i in range(8)]
    self.assertTrue(all(p.wait() == 0 for p in procs))
    self.assertEqual(len({c['id'] for c in self.succeed('pending')}), 8)

def test_a_corrupt_queue_is_reported_and_kept(self):  # Review Focus 5
    self.queue_path.write_text('{not json')
    self.assertIn('rule-candidates.json', self.fail('pending'))
    self.assertEqual(self.queue_path.read_text(), '{not json')
```

- [x] **Step 2: Run to verify failure** — FAIL
- [x] **Step 3: Implement the queue functions and commands** (every command that reads or writes the queue runs inside `locked`)
- [x] **Step 4: Run to verify pass** — PASS
- [x] **Step 5: Commit** — `git commit -m "rules: candidate queue with dedupe and lock"`

---

### Task 6: `accept`: write, supersede, cap, commit

**Files:**
- Modify: `scripts/rules.py`
- Test: `scripts/test_rules.py`

**Interfaces:**
- Consumes: everything above.
- Produces: `commit_paths(repo: Path, paths: list[Path], message: str, mode: str) -> str | None` (returns the commit sha, `None` when `mode == "none"`); `repo_busy(repo: Path) -> str | None` (reason when `.git/rebase-merge`, `.git/rebase-apply`, `.git/MERGE_HEAD` or `.git/CHERRY_PICK_HEAD` exists); CLI `accept ID [--as rule|decision] [--supersedes R-…|D-…] [--text TEXT] [--title TITLE]` → `{"id": "R-004"|"D-0012", "paths": [...], "commit": sha|null}`; the candidate becomes `status: "accepted", "savedAs": id`.

Order inside `accept`, all under `locked`: check `repo_busy`; check that every path it will write has no uncommitted change (`git status --porcelain -- <paths>` empty); compute the new files in memory; write; regenerate the index; commit. Any failure before the write changes nothing; a failed commit restores the written files from `HEAD` (`git checkout -- <paths>`, and deletes files that are new) and leaves the candidate pending.

- [x] **Step 1: Write the failing tests**

```python
def test_accepting_a_rule_writes_the_block_and_commits_only_those_files(self):
    (self.repo / 'notes.txt').write_text('unrelated work in progress')
    cid = self.succeed('propose', payload=self.candidate(text='Use pnpm, never npm.'))['id']
    out = self.succeed('accept', cid)
    self.assertEqual(out['id'], 'R-001')
    self.assertEqual(self.git('log', '-1', '--format=%s'), 'docs(rules): add R-001')
    self.assertEqual(sorted(self.git('show', '--name-only', '--format=', 'HEAD').split()), ['AGENTS.md', 'CLAUDE.md'])
    self.assertIn('?? notes.txt', self.git('status', '--porcelain'))

def test_superseding_moves_the_old_rule_to_history(self):
    self.accept_rule('Use npm.')
    cid = self.succeed('propose', payload=self.candidate(text='Use pnpm, never npm.'))['id']
    self.succeed('accept', cid, '--supersedes', 'R-001')
    self.assertEqual([r['id'] for r in self.succeed('rules')], ['R-002'])
    self.assertIn('R-001 → replaced by R-002', (self.repo / 'docs/decisions/RULES-HISTORY.md').read_text())
    self.assertEqual(self.git('log', '-1', '--format=%s'), 'docs(rules): replace R-001 with R-002')

def test_superseding_a_decision_keeps_both_files(self):
    self.accept_decision('Usage-based billing', scope=['src/billing/**'])
    cid = self.succeed('propose', payload=self.candidate(kind='decision', text='Monthly invoices', scope=['src/billing/**']))['id']
    self.succeed('accept', cid, '--supersedes', 'D-0001')
    statuses = {d['id']: d['status'] for d in self.succeed('decisions', '--all')}
    self.assertEqual(statuses, {'D-0001': 'superseded', 'D-0002': 'active'})

def test_the_rule_cap_is_enforced(self):
    self.write_config(capture={'maxRules': 1})
    self.accept_rule('First rule.')
    cid = self.succeed('propose', payload=self.candidate(text='Second rule.'))['id']
    self.assertIn('maxRules', self.fail('accept', cid))

def test_a_busy_or_dirty_repository_changes_nothing(self):  # Review Focus 3
    cid = self.succeed('propose', payload=self.candidate())['id']
    (self.repo / 'AGENTS.md').write_text('hand edit, not committed\n')
    self.fail('accept', cid)
    self.assertEqual((self.repo / 'AGENTS.md').read_text(), 'hand edit, not committed\n')
    (self.repo / 'AGENTS.md').unlink()
    (self.repo / '.git/MERGE_HEAD').write_text('0' * 40)
    self.assertIn('merge', self.fail('accept', cid))
    self.assertEqual(self.succeed('pending')[0]['id'], cid)
```

- [x] **Step 2: Run to verify failure** — FAIL
- [x] **Step 3: Implement `repo_busy`, `commit_paths`, `accept`**

The test-only commands of Tasks 1–4 (`normalize`, `render-test`, `write-decision-test`, `next-id-test`, `glob-test`) stay, hidden from `--help` with `argparse.SUPPRESS`; the `accept_rule` / `accept_decision` test helpers use `propose` + `accept`. A rule accept writes only `AGENTS.md` (and `CLAUDE.md` when needed); the decisions index and `RULES-HISTORY.md` are written only when a decision is added or replaced, or a rule is replaced.

`commit_paths` uses `git -C <repo> add -- <paths>` then `git -C <repo> commit --only -m <message> -- <paths>`; it never passes `--no-verify` and never pushes. A rule accepted `--as decision` (or the reverse) uses the candidate's text; `--title` sets a decision's title (default: the text up to the first period, max 80 chars).

- [x] **Step 4: Run to verify pass** — PASS
- [x] **Step 5: Commit** — `git commit -m "rules: accept with supersede, rule cap and scoped commit"`

---

### Task 7: `lint` and `demote`

**Files:**
- Modify: `scripts/rules.py`
- Test: `scripts/test_rules.py`

**Interfaces:**
- Produces: CLI `lint` → `{"ok": bool, "problems": [{"path", "message"}]}` (exit 0 either way); `demote R-… --scope GLOB... [--title TITLE]` → turns a rule into an active decision, removes it from the block, commits `docs(rules): demote R-003 to D-0014`.

Lint checks: block parse errors; rule count above `maxRules`; duplicate decision ids; frontmatter outside the subset; `supersedes`/`superseded_by` pointing to a missing id or not mirrored; `README.md` differing from what `write_index` would produce; a rule `ref` to a missing decision; `CLAUDE.md` without the import.

- [x] **Step 1: Write the failing tests**

```python
def test_lint_is_clean_after_accepts_and_flags_hand_breakage(self):
    self.accept_rule('Use pnpm.')
    self.accept_decision('Monthly invoices', scope=['src/billing/**'])
    self.assertTrue(self.succeed('lint')['ok'])
    (self.repo / 'docs/decisions/README.md').write_text('# edited by hand\n')
    problems = self.succeed('lint')['problems']
    self.assertEqual([p['path'] for p in problems], ['docs/decisions/README.md'])

def test_demote_moves_a_rule_to_a_scoped_decision(self):
    self.accept_rule('Never touch the legacy importer.')
    out = self.succeed('demote', 'R-001', '--scope', 'src/importer/**')
    self.assertEqual(out['id'], 'D-0001')
    self.assertEqual(self.succeed('rules'), [])
    self.assertEqual([d['id'] for d in self.succeed('match', '--paths', 'src/importer/a.py')], ['D-0001'])
```

- [x] **Step 2: Run to verify failure** — FAIL
- [x] **Step 3: Implement `lint` and `demote`** (`demote` follows `accept`'s busy/dirty checks and rollback)
- [x] **Step 4: Run to verify pass** — PASS
- [x] **Step 5: Commit** — `git commit -m "rules: lint and demote"`

---

### Task 8: Pending line in the coordinator's prompt (Claude, Codex, OpenCode)

**Files:**
- Modify: `hooks/register.mjs`, `hooks/register.test.mjs`
- Modify: `codex/hooks.mjs`, `codex/test/hooks.test.mjs`

**Interfaces:**
- Consumes: the queue file format (Task 5).
- Produces: `export function pendingRulesLine(queueText: string): string | null` in `hooks/register.mjs` — counts candidates with `status === "pending"` and no `askedAt`; returns `null` for 0, invalid JSON or a wrong shape; otherwise exactly
  `[T3O_RULES_PENDING] ${n} rule or decision candidate${n === 1 ? "" : "s"} wait for the user's answer. Ask about them once, at the end of your reply (see "Project rules and decisions").`
  Claude `prompt.submit` and Codex `promptContext` append it after the reminder, separated by `\n\n`, for the coordinator role only.

- [x] **Step 1: Write the failing tests**

```js
// hooks/register.test.mjs
test("pendingRulesLine counts only unasked pending candidates", () => {
  const queue = (candidates) => JSON.stringify({ version: 1, candidates });
  assert.equal(pendingRulesLine(queue([])), null);
  assert.equal(pendingRulesLine("{not json"), null);  // Review Focus 5
  assert.equal(pendingRulesLine(JSON.stringify({ candidates: "x" })), null);
  assert.match(pendingRulesLine(queue([{ status: "pending", askedAt: null }, { status: "pending", askedAt: "2026-12-17T08:00:00Z" }, { status: "rejected" }])),
    /^\[T3O_RULES_PENDING\] 1 rule or decision candidate wait/);
});

test("the coordinator's reminder gets the pending line; a worker's does not", async () => {
  // harness: fs.read returns a queue with one unasked pending candidate for paths ending in rule-candidates.json
  // coordinator page → context is [reminder, line] joined; worker page → reminder only
});

// codex/test/hooks.test.mjs
test("promptContext appends the pending line for the coordinator and survives a corrupt queue", async () => {
  // write projects/demo/rule-candidates.json with one unasked candidate → additionalContext ends with the line
  // overwrite it with "{not json" → additionalContext is exactly the coordinator reminder
});
```

The Claude harness in `hooks/register.test.mjs` needs `fs.exists` to answer per path (config, queue) instead of the single `config !== null`; extend `harness()` with an optional `files` map.

- [x] **Step 2: Run to verify failure**

Run: `node --test hooks/*.test.mjs codex/test/*.test.mjs` → FAIL

- [x] **Step 3: Implement `pendingRulesLine` and the two call sites** (read errors are caught; the reminder is returned unchanged)
- [x] **Step 4: Run the whole JS suite**

Run: `node --test hooks/*.test.mjs scripts/*.test.mjs codex/test/*.test.mjs opencode/test/*.test.mjs` → PASS (OpenCode inherits through `promptContext`; its tests must still pass unchanged)

- [x] **Step 5: Commit** — `git commit -m "hooks: tell the coordinator when rule candidates wait"`

---

### Task 9: Coordinator reminder item and upgrade

**Files:**
- Modify: `templates/coordinator.md`
- Modify: `scripts/upgrade-reminders.mjs`, `scripts/upgrade-reminders.test.mjs`

**Interfaces:**
- Consumes: `templateItem`, `withItem` (existing in `scripts/upgrade-reminders.mjs`).
- Produces: a new `ITEMS` entry `{ file: "coordinator.md", marker: "- Project rules and decisions:", anchor: "- An ended turn", needsRepo: true }`; `upgradeItems` skips it with `no repoPath, skipped` when the project has no `repoPath`.

The template item, inserted before `- An ended turn`, worded exactly:

```text
- Project rules and decisions: when the user states something that should hold for the
  project beyond the current task (always/never, "from now on", a choice with its reason), run
  `python3 "{{PLUGIN_ROOT}}/scripts/rules.py" --project {{PROJECT_NAME}} propose` with one
  rewritten sentence in English, the reason and the message link. At the end of your reply, ask the user
  once, in one line, whether to save it as a project rule or decision, naming any similar or
  replaced entry it returned; then `asked <id>`. Save only on their yes (`accept <id>`), `reject`
  on no. A one-off instruction for this task is not a rule. Before briefing a worker, add the
  decisions from `match --paths <files>` (or `search`) to the brief, 5 at most.
```

- [x] **Step 1: Write the failing test**

```js
test("the rules item is added only to projects with a repoPath", async () => {
  // two projects in a temp T3O_HOME, one with repoPath; run upgradeItems for both
  // → the one with repoPath gains "- Project rules and decisions:" right before "- An ended turn", with a .bak
  // → the other is unchanged and the log says "no repoPath, skipped"
});
```

- [x] **Step 2: Run to verify failure** — `node --test scripts/upgrade-reminders.test.mjs` → FAIL
- [x] **Step 3: Add the template item and the `needsRepo` handling**
- [x] **Step 4: Run to verify pass** — PASS
- [x] **Step 5: Commit** — `git commit -m "coordinator reminder: project rules and decisions item"`

---

### Task 10: Skills, setup, config example and docs

**Files:**
- Modify: `skills/orchestrate/SKILL.md`, `skills/memory/SKILL.md`, `skills/setup/SKILL.md`
- Modify: `config.example.json`, `README.md`, `llms.txt`

No new code; the deliverable is the instructions the models follow, so each change below is checkable by reading.

- [x] **Step 1: `skills/orchestrate/SKILL.md`** — new section "### Project rules and decisions" under Coordinator: the one-off test from the spec ("would an agent starting next month act differently?"), the propose → ask → asked → accept/reject sequence with the exact commands, how to word a conflict ("This replaces R-002 ('…'). Should I?"), what "later" means (leave it pending; do not raise it again unless the user asks), and recall before briefs (`match`, `search`, 5 at most, id + title + path). Under Worker: "Never edit the t3o block of `AGENTS.md` or `docs/decisions/` yourself; state a decision and its reason in your answer."
- [x] **Step 2: `skills/memory/SKILL.md`** — in "Decide for each fact kept": when the fact is a user decision or rule that binds the target project (not how to run t3-orchestration) and the project has a `repoPath`, also run `rules.py --project <name> propose` with `origin: "memory"` and the same source; a refusal for an existing or rejected entry is normal. It still never messages the coordinator.
- [x] **Step 3: `skills/setup/SKILL.md`** — in "Collect the decisions", ask for the target repository path (default: the T3 project's folder) and record it as `repoPath`; mention `capture` defaults; in "Check it end to end", add: say "from now on we always use pnpm" to the coordinator → it asks one line → on yes, `AGENTS.md` has `R-001` and a commit `docs(rules): add R-001`.
- [x] **Step 4: `config.example.json`, `README.md`, `llms.txt`** — add `repoPath` and `capture` to the example; README: a "Project rules and decisions" paragraph under How it works, the `rules.py` line in Layout, `python3 scripts/test_rules.py` in Development; `llms.txt`: one bullet.
- [x] **Step 5: Verify the whole repository**

Run:
```bash
node --test hooks/*.test.mjs scripts/*.test.mjs codex/test/*.test.mjs opencode/test/*.test.mjs
python3 scripts/test_memory.py
python3 scripts/test_rules.py
claude plugin validate .
```
Expected: all pass; `claude plugin validate` may be unavailable in a cloud session — then say so in the report instead of claiming it passed.

- [x] **Step 6: Commit** — `git commit -m "docs: project rules and decisions capture"`

---

## Implementation notes (2026-12-17)

All ten tasks are implemented, one commit each. Results: `scripts/test_rules.py` 36 tests, the JS
suite 52 tests, `scripts/test_memory.py` 4 tests, all passing; `claude plugin validate .` passes.
Measured recall baseline on the fixture: top-3 = 0.90; the three misses are the cross-language
queries. Where the code forced or suggested a change from the plan:

1. **Test helper name.** The plan's `fail` helper is `refuse`: `unittest.TestCase.fail` is what
   every failed assertion calls, so overriding it breaks failure reporting.
2. **Commands without a project.** `normalize`, `recall`, `glob-test` and `next-id-test` do not
   read the config, so they run without a `repoPath`.
3. **First decision adds the pointer.** Accepting a decision while `AGENTS.md` has no t3o block
   also writes the block (with no rules) and the `CLAUDE.md` import, so agents outside
   t3-orchestration can find `docs/decisions/README.md` through the pointer, as the spec intends.
4. **`commit: "none"`.** The "no uncommitted changes" check is skipped in that mode; otherwise the
   second accept would always be refused by the first one's uncommitted files. The busy check
   (merge/rebase) still applies.
5. **Rollback.** A failed commit restores the files from their contents read before writing and
   unstages them (`git reset -- <paths>`), instead of `git checkout -- <paths>`, which would
   restore the copy `git add` had just staged.
6. **Rule ids are never reused.** `next_id` for rules also counts the ids in `RULES-HISTORY.md`,
   so after `R-003` is replaced or demoted, no new rule gets `R-003`.
7. **Empty block.** A block with no rules shows `- (none yet)`; the parser accepts that line.
8. **Folder paths in `match`.** A path ending in `/` (a folder named in a brief) matches the
   decisions whose scope points inside it, and `src/billing/**` also matches the folder
   `src/billing` itself.
9. **`--supersedes` keeps kinds apart.** A rule replaces only a current rule and a decision only
   an active decision.
10. **Demoted decisions' source.** Rules carry no source, so `demote` records
    `file://<AGENTS.md path>#R-…` and a body line saying which rule it was.
11. **Queue path in the Claude mod.** The mod reads the queue under `$HOME/.t3-orchestration`,
    like its config; `rules.py` and the Codex hooks also honour `T3O_HOME`.
12. **Permissions.** Unlike `memory.py`, `rules.py` sets no `umask 077`: files written in the
    target repository keep their mode (new ones get 0644). The queue file is 0600.
13. **`lint`** compares `README.md` with the generated index only when decision ids are unique;
    with duplicates, it reports the duplicates first.

## Live check (the user, in T3 Code)

Not automatable here; list it in the PR so the user can run it:

1. Set `repoPath` for one project, run `node scripts/upgrade-reminders.mjs`, restart the coordinator thread.
2. Tell the coordinator, in Turkish, a lasting rule mixed into a task ("bu butonu düzelt; bu arada bundan sonra hep pnpm kullanıyoruz"). It should do the task part and ask one line about pnpm.
3. Answer yes: `AGENTS.md` gains `R-001`, `CLAUDE.md` imports it, one commit appears, nothing is pushed.
4. Say a near-duplicate a day later: it should name `R-001` instead of adding `R-002`.
5. Make a decision inside a worker thread only; after the next memory pass, the coordinator's next reply should mention one waiting candidate.
6. Open a Codex and an OpenCode worker in that repository and ask each what the project rules are: both quote `R-001`.

## Later (not in this plan)

- `sqlite-vec` embeddings as a second ranker, when `recall` on real data falls below 0.90 top-3.
- Injecting matching decisions per tool call (Claude `PreToolUse`, equivalents on Codex/OpenCode).
- An `auto` capture mode for decisions only, once the user trusts it; rules stay ask-first (spec decision 6).
