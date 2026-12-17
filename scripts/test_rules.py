"""End-to-end checks of rules.py through its command line, as the coordinator and the memory thread call it."""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('rules.py')
FIXTURE = Path(__file__).parent / 'fixtures' / 'rules-recall.json'


class RulesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        root = Path(self.directory.name)
        self.home = root / 'home'
        self.home.mkdir()
        self.repo = root / 'repo'
        self.repo.mkdir()
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.name', 'Test')
        self.git('config', 'user.email', 'test@example.com')
        self.git('config', 'commit.gpgsign', 'false')
        (self.repo / 'README.md').write_text('# Demo\n')
        self.git('add', 'README.md')
        self.git('commit', '-q', '-m', 'initial')
        self.write_config()

    def tearDown(self) -> None:
        self.directory.cleanup()

    def write_config(self, repoPath: object = '', **extra: object) -> None:
        project = {'name': 'demo', 'projectId': 'p', 'coordinatorThreadId': 'c',
                   'repoPath': str(self.repo) if repoPath == '' else repoPath, **extra}
        if project['repoPath'] is None:
            del project['repoPath']
        (self.home / 'config.json').write_text(json.dumps({'version': 1, 'projects': [project]}))

    def git(self, *arguments: str) -> str:
        result = subprocess.run(['git', '-C', str(self.repo), *arguments], capture_output=True, text=True, check=True)
        return result.stdout.strip()

    def command(self, *arguments: str) -> list[str]:
        return [sys.executable, '-I', str(SCRIPT), '--project', 'demo', *arguments]

    def environment(self) -> dict[str, str]:
        return {**os.environ, 'T3O_HOME': str(self.home)}

    def run_rules(self, *arguments: str, payload: object = None) -> subprocess.CompletedProcess:
        return subprocess.run(
            self.command(*arguments), env=self.environment(),
            input=json.dumps(payload) if payload is not None else '',
            capture_output=True, text=True, check=False,
        )

    def spawn_rules(self, *arguments: str, payload: object = None) -> subprocess.Popen:
        process = subprocess.Popen(self.command(*arguments), env=self.environment(), stdin=subprocess.PIPE,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, text=True)
        process.stdin.write(json.dumps(payload) if payload is not None else '')
        process.stdin.close()
        return process

    def succeed(self, *arguments: str, payload: object = None):
        result = self.run_rules(*arguments, payload=payload)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    # Named `refuse`, not the plan's `fail`: TestCase.fail is what every failed assertion calls.
    def refuse(self, *arguments: str, payload: object = None) -> str:
        result = self.run_rules(*arguments, payload=payload)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertTrue(result.stderr.startswith('Rules operation failed: '), result.stderr)
        return result.stderr

    # Task 1: project config, normalization and fingerprint

    def test_status_reports_the_configured_paths(self) -> None:
        status = self.succeed('status')
        self.assertEqual(status['repo'], str(self.repo))
        self.assertEqual(status['rulesFile'], 'AGENTS.md')
        self.assertEqual(status['decisionsDir'], 'docs/decisions')
        self.assertEqual((status['rules'], status['decisions'], status['pending']), (0, 0, 0))

    def test_a_project_without_repo_path_explains_how_to_enable_capture(self) -> None:
        self.write_config(repoPath=None)
        self.assertIn('repoPath', self.refuse('status'))
        self.write_config(repoPath=str(self.home))
        self.assertIn('repoPath', self.refuse('status'))

    def test_invalid_capture_settings_are_refused(self) -> None:
        for capture in [{'maxRules': 0}, {'maxRules': '40'}, {'commit': 'push'}, {'rulesFile': '../x.md'}]:
            self.write_config(capture=capture)
            self.refuse('status')

    def test_turkish_casing_normalizes_to_one_fingerprint(self) -> None:  # Review Focus 1
        out = self.succeed('normalize', 'İstanbul ISTANBUL istanbul ılık Ilık')
        self.assertEqual(out['normalized'], 'istanbul istanbul istanbul ilik ilik')
        a = self.succeed('normalize', 'Tarihler UTC saklanır.')['fingerprint']
        b = self.succeed('normalize', '  tarihler utc SAKLANIR ')['fingerprint']
        self.assertEqual(a, b)
        self.assertEqual(self.succeed('normalize', 'Use the pnpm and npm')['tokens'], ['use', 'pnpm', 'npm'])


    # Task 2: AGENTS.md managed block and CLAUDE.md import

    def test_block_is_appended_and_outside_text_is_kept(self) -> None:
        (self.repo / 'AGENTS.md').write_text('# Team notes\n\nKeep this.\n')
        self.succeed('render-test', payload={'rules': [{'id': 'R-001', 'text': 'Use pnpm.', 'ref': None}]})
        text = (self.repo / 'AGENTS.md').read_text()
        self.assertTrue(text.startswith('# Team notes\n\nKeep this.\n\n<!-- t3o:rules:start'))
        self.assertIn('- R-001: Use pnpm.\n', text)
        self.assertIn('docs/decisions/README.md', text)
        self.assertTrue(text.endswith('<!-- t3o:rules:end -->\n'))
        self.assertEqual(self.succeed('rules'), [{'id': 'R-001', 'text': 'Use pnpm.', 'ref': None}])

    def test_the_block_is_replaced_in_place(self) -> None:
        self.succeed('render-test', payload={'rules': [{'id': 'R-001', 'text': 'Use pnpm.', 'ref': None}]})
        with (self.repo / 'AGENTS.md').open('a') as output:
            output.write('\n## After\n\nKept too.\n')
        rules = [{'id': 'R-001', 'text': 'Use pnpm.', 'ref': None},
                 {'id': 'R-002', 'text': 'Never call the payment API from the client.', 'ref': 'D-0004'}]
        self.succeed('render-test', payload={'rules': rules})
        text = (self.repo / 'AGENTS.md').read_text()
        self.assertEqual(text.count('t3o:rules:start'), 1)
        self.assertTrue(text.endswith('\n## After\n\nKept too.\n'))
        self.assertIn('- R-002: Never call the payment API from the client. (D-0004)\n', text)
        self.assertEqual(self.succeed('rules'), rules)

    def test_a_broken_block_is_refused_and_left_unchanged(self) -> None:  # Review Focus 2
        for broken in ['<!-- t3o:rules:start -->\n- R-001: A\n',
                       '- R-001: A\n<!-- t3o:rules:end -->\n',
                       '<!-- t3o:rules:start -->\n- R-001: A\n- R-001: B\n<!-- t3o:rules:end -->\n',
                       '<!-- t3o:rules:start -->\nsomething else\n<!-- t3o:rules:end -->\n']:
            (self.repo / 'AGENTS.md').write_text(broken)
            self.refuse('render-test', payload={'rules': []})
            self.refuse('rules')
            self.assertEqual((self.repo / 'AGENTS.md').read_text(), broken)
            self.assertFalse((self.repo / 'CLAUDE.md').exists())

    def test_claude_md_imports_agents_md_once(self) -> None:
        self.succeed('render-test', payload={'rules': []})
        self.assertEqual((self.repo / 'CLAUDE.md').read_text(), '@AGENTS.md\n')
        (self.repo / 'CLAUDE.md').write_text('# Claude\n')
        self.succeed('render-test', payload={'rules': []})
        self.succeed('render-test', payload={'rules': []})
        self.assertEqual((self.repo / 'CLAUDE.md').read_text(), '# Claude\n\n@AGENTS.md\n')

    def test_a_claude_md_link_to_agents_md_is_left_alone(self) -> None:
        (self.repo / 'AGENTS.md').write_text('# Shared\n')
        (self.repo / 'CLAUDE.md').symlink_to('AGENTS.md')
        self.succeed('render-test', payload={'rules': [{'id': 'R-001', 'text': 'Use pnpm.', 'ref': None}]})
        self.assertNotIn('@AGENTS.md', (self.repo / 'AGENTS.md').read_text())
        self.assertTrue((self.repo / 'CLAUDE.md').is_symlink())

    # Task 3: decision files, index and rules history

    def decision(self, **changes: object) -> dict:
        return {'id': 'D-0001', 'title': 'Billing uses monthly invoices', 'status': 'active',
                'date': '2026-12-17', 'scope': ['src/billing/**'], 'tags': ['billing'],
                'source': 't3-thread://v1/t#3', 'supersedes': None, 'superseded_by': None,
                'body': 'Monthly.\n\nWhy: fees.', **changes}

    def test_decision_round_trip_and_index(self) -> None:
        self.succeed('write-decision-test', payload=self.decision())
        path = self.repo / 'docs/decisions/0001-billing-uses-monthly-invoices.md'
        self.assertTrue(path.read_text().startswith('---\nid: D-0001\ntitle: Billing uses monthly invoices\n'))
        listed = self.succeed('decisions')
        self.assertEqual(listed[0]['scope'], ['src/billing/**'])
        self.assertEqual(listed[0]['body'], 'Monthly.\n\nWhy: fees.')
        self.assertEqual(listed[0]['path'], 'docs/decisions/0001-billing-uses-monthly-invoices.md')
        index = (self.repo / 'docs/decisions/README.md').read_text()
        self.assertIn('- [D-0001](0001-billing-uses-monthly-invoices.md) Billing uses monthly invoices — src/billing/**\n', index)

    def test_superseded_decisions_are_listed_apart(self) -> None:
        self.succeed('write-decision-test', payload=self.decision(status='superseded', superseded_by='D-0002'))
        self.succeed('write-decision-test', payload=self.decision(id='D-0002', title='Quarterly invoices', supersedes='D-0001', scope=[]))
        self.assertEqual([d['id'] for d in self.succeed('decisions')], ['D-0002'])
        self.assertEqual([d['id'] for d in self.succeed('decisions', '--all')], ['D-0001', 'D-0002'])
        index = (self.repo / 'docs/decisions/README.md').read_text()
        self.assertIn('- [D-0002](0002-quarterly-invoices.md) Quarterly invoices\n', index)
        self.assertIn('## Superseded\n\n- D-0001 → D-0002: Billing uses monthly invoices\n', index)

    def test_next_id_skips_gaps_and_pads(self) -> None:
        self.assertEqual(self.succeed('next-id-test', payload={'prefix': 'D', 'existing': ['D-0001', 'D-0007'], 'width': 4})['id'], 'D-0008')
        self.assertEqual(self.succeed('next-id-test', payload={'prefix': 'R', 'existing': [], 'width': 3})['id'], 'R-001')
        self.assertEqual(self.succeed('next-id-test', payload={'prefix': 'R', 'existing': ['R-999'], 'width': 3})['id'], 'R-1000')

    def test_frontmatter_outside_the_subset_is_reported_not_rewritten(self) -> None:
        weird = '---\nid: D-0002\nscope:\n  - a/**\n---\nBody\n'
        (self.repo / 'docs/decisions').mkdir(parents=True, exist_ok=True)
        (self.repo / 'docs/decisions/0002-x.md').write_text(weird)
        self.assertIn('0002-x.md', self.refuse('decisions'))
        self.assertEqual((self.repo / 'docs/decisions/0002-x.md').read_text(), weird)

    # Task 4: search (BM25) and scope matching

    def add_rule(self, rule_id: str, text: str, ref: str | None = None) -> None:
        rules = self.succeed('rules') + [{'id': rule_id, 'text': text, 'ref': ref}]
        self.succeed('render-test', payload={'rules': rules})

    def add_decision(self, decision_id: str, **changes: object) -> None:
        number = int(decision_id.split('-')[1])
        self.succeed('write-decision-test', payload=self.decision(
            id=decision_id, title=changes.pop('title', f'Decision {number}'), **changes))

    def test_glob_match(self) -> None:
        cases = [('src/billing/**', 'src/billing/a/b.ts', True), ('src/billing/**', 'src/billingx/a.ts', False),
                 ('src/billing/**', 'src/billing', True), ('src/billing/**', 'src/billing/', True),
                 ('src/*.ts', 'src/a.ts', True), ('src/*.ts', 'src/a/b.ts', False),
                 ('docs/', 'docs/x/y.md', True), ('**/*.sql', 'db/m/001.sql', True),
                 ('**/*.sql', '001.sql', True), ('src/?.ts', 'src/a.ts', True), ('src/?.ts', 'src/ab.ts', False),
                 ('src/billing/**', 'src/', True), ('src/billing/**', './src/billing/x.ts', True),
                 ('a.b/**', 'axb/c', False)]
        for pattern, path, expected in cases:
            self.assertEqual(self.succeed('glob-test', payload={'pattern': pattern, 'path': path})['match'], expected, (pattern, path))

    def test_match_returns_only_active_decisions_in_scope(self) -> None:
        self.add_decision('D-0001', scope=['src/billing/**'])
        self.add_decision('D-0002', scope=['src/auth/**'])
        self.add_decision('D-0003', scope=['src/billing/**'], status='superseded', superseded_by='D-0001')
        self.add_decision('D-0004', scope=[])
        found = self.succeed('match', '--paths', 'src/billing/invoice.ts', 'README.md')
        self.assertEqual([d['id'] for d in found], ['D-0001'])
        self.assertEqual(found[0]['path'], 'docs/decisions/0001-decision-1.md')
        self.assertEqual([d['id'] for d in self.succeed('match', '--paths', 'src/')], ['D-0001', 'D-0002'])

    def test_search_finds_turkish_text_whatever_the_casing(self) -> None:  # Review Focus 1
        self.add_rule('R-001', 'Tarihler UTC olarak saklanır, İstanbul saatiyle gösterilir.')
        self.add_rule('R-002', 'Use pnpm, never npm.')
        self.add_decision('D-0001', title='Billing uses monthly invoices', scope=[])
        self.assertEqual(self.succeed('search', 'ISTANBUL utc')[0]['id'], 'R-001')
        top = self.succeed('search', 'monthly invoices')[0]
        self.assertEqual((top['id'], top['kind'], top['path']), ('D-0001', 'decision', 'docs/decisions/0001-billing-uses-monthly-invoices.md'))
        self.assertEqual(self.succeed('search', 'nothing like this'), [])

    def test_search_skips_superseded_decisions_unless_asked(self) -> None:
        self.add_decision('D-0001', title='Usage based billing', status='superseded', superseded_by='D-0002', scope=[])
        self.assertEqual(self.succeed('search', 'usage billing'), [])
        self.assertEqual([e['id'] for e in self.succeed('search', 'usage billing', '--all')], ['D-0001'])

    def test_recall_fixture_does_not_regress(self) -> None:
        result = self.succeed('recall', str(FIXTURE))
        baseline = json.loads(FIXTURE.read_text())['baseline']
        self.assertGreaterEqual(result['top3'], baseline, result['misses'])

    # Task 5: candidate queue

    @property
    def queue_path(self) -> Path:
        return self.home / 'projects' / 'demo' / 'rule-candidates.json'

    def candidate(self, **changes: object) -> dict:
        return {'kind': 'rule', 'text': 'Use pnpm, never npm.', 'reason': 'The lockfile is pnpm-lock.yaml.',
                'source': 't3-thread://v1/coordinator#5', 'origin': 'coordinator', **changes}

    def test_propose_returns_similar_entries_and_refuses_exact_duplicates(self) -> None:
        self.add_rule('R-001', 'Use pnpm, never npm.')
        out = self.succeed('propose', payload=self.candidate(text='We use pnpm for every install.'))
        self.assertRegex(out['id'], r'^c-[0-9a-f]{8}$')
        self.assertEqual(out['status'], 'pending')
        self.assertEqual(out['similar'][0]['id'], 'R-001')
        self.assertIn('R-001', self.refuse('propose', payload=self.candidate(text='use PNPM, never npm')))
        self.assertIn(out['id'], self.refuse('propose', payload=self.candidate(text='We use pnpm for every install!')))
        self.assertEqual(self.succeed('status')['pending'], 1)

    def test_a_rejected_sentence_is_not_proposed_again(self) -> None:
        cid = self.succeed('propose', payload=self.candidate())['id']
        self.assertEqual(self.succeed('reject', cid)['status'], 'rejected')
        self.assertIn('rejected ' + cid, self.refuse('propose', payload=self.candidate(origin='memory')))
        self.assertEqual(self.succeed('pending'), [])

    def test_asked_candidates_stay_pending(self) -> None:
        cid = self.succeed('propose', payload=self.candidate())['id']
        self.assertIsNone(self.succeed('pending')[0]['askedAt'])
        self.assertEqual(self.succeed('asked', cid), {'asked': 1})
        self.assertIsNotNone(self.succeed('pending')[0]['askedAt'])
        self.refuse('asked', 'c-00000000')

    def test_invalid_candidates_are_refused(self) -> None:
        for change in [{'kind': 'note'}, {'source': 'somewhere'}, {'origin': 'worker'}, {'text': ''},
                       {'text': 'x' * 301}, {'text': 'two\nlines'}, {'scope': 'src/**'}, {'tags': [1]}]:
            self.refuse('propose', payload=self.candidate(**change))
        self.assertFalse(self.queue_path.exists())

    def test_concurrent_proposals_all_land(self) -> None:  # Review Focus 4
        procs = [self.spawn_rules('propose', payload=self.candidate(text=f'Rule number {i}.')) for i in range(8)]
        self.assertTrue(all(process.wait() == 0 for process in procs))
        self.assertEqual(len({c['id'] for c in self.succeed('pending')}), 8)

    def test_a_corrupt_queue_is_reported_and_kept(self) -> None:  # Review Focus 5
        self.queue_path.parent.mkdir(parents=True)
        self.queue_path.write_text('{not json')
        self.assertIn('rule-candidates.json', self.refuse('pending'))
        self.refuse('propose', payload=self.candidate())
        self.assertEqual(self.queue_path.read_text(), '{not json')

    # Task 6: accept

    def accept_rule(self, text: str) -> dict:
        return self.succeed('accept', self.succeed('propose', payload=self.candidate(text=text))['id'])

    def accept_decision(self, text: str, scope: list[str] | None = None, *extra: str) -> dict:
        cid = self.succeed('propose', payload=self.candidate(kind='decision', text=text, scope=scope or []))['id']
        return self.succeed('accept', cid, *extra)

    def test_accepting_a_rule_writes_the_block_and_commits_only_those_files(self) -> None:
        (self.repo / 'notes.txt').write_text('unrelated work in progress')
        (self.repo / 'README.md').write_text('# Demo, edited\n')
        cid = self.succeed('propose', payload=self.candidate(text='Use pnpm, never npm.'))['id']
        out = self.succeed('accept', cid)
        self.assertEqual(out['id'], 'R-001')
        self.assertEqual(sorted(out['paths']), ['AGENTS.md', 'CLAUDE.md'])
        self.assertEqual(out['commit'], self.git('rev-parse', 'HEAD'))
        self.assertEqual(self.git('log', '-1', '--format=%s'), 'docs(rules): add R-001')
        self.assertEqual(sorted(self.git('show', '--name-only', '--format=', 'HEAD').split()), ['AGENTS.md', 'CLAUDE.md'])
        status = self.git('status', '--porcelain')
        self.assertIn('?? notes.txt', status)
        self.assertIn('M README.md', status)
        self.assertEqual(self.succeed('rules'), [{'id': 'R-001', 'text': 'Use pnpm, never npm.', 'ref': None}])
        self.assertEqual(self.succeed('pending'), [])
        self.assertIn('accepted', self.refuse('accept', cid))

    def test_superseding_moves_the_old_rule_to_history(self) -> None:
        self.accept_rule('Use npm.')
        cid = self.succeed('propose', payload=self.candidate(text='Use pnpm, never npm.'))['id']
        self.succeed('accept', cid, '--supersedes', 'R-001')
        self.assertEqual([r['id'] for r in self.succeed('rules')], ['R-002'])
        history = (self.repo / 'docs/decisions/RULES-HISTORY.md').read_text()
        self.assertIn('- R-001 → replaced by R-002 on ', history)
        self.assertTrue(history.endswith(': Use npm.\n'))
        self.assertEqual(self.git('log', '-1', '--format=%s'), 'docs(rules): replace R-001 with R-002')
        # A replaced id is never given out again.
        self.assertEqual(self.accept_rule('Use Node 22.')['id'], 'R-003')

    def test_superseding_a_decision_keeps_both_files(self) -> None:
        first = self.accept_decision('Usage-based billing.', ['src/billing/**'])
        self.assertEqual(first['id'], 'D-0001')
        self.assertEqual(self.git('log', '-1', '--format=%s'), 'docs(decisions): add D-0001')
        self.assertIn('docs/decisions/0001-usage-based-billing.md', first['paths'])
        # The first decision also adds the AGENTS.md pointer, so agents outside t3-orchestration find it.
        self.assertIn('docs/decisions/README.md', (self.repo / 'AGENTS.md').read_text())
        second = self.accept_decision('Monthly invoices, not usage-based billing.', ['src/billing/**'], '--supersedes', 'D-0001')
        statuses = {d['id']: d['status'] for d in self.succeed('decisions', '--all')}
        self.assertEqual(statuses, {'D-0001': 'superseded', 'D-0002': 'active'})
        self.assertEqual(self.git('log', '-1', '--format=%s'), 'docs(decisions): replace D-0001 with D-0002')
        decisions = {d['id']: d for d in self.succeed('decisions', '--all')}
        self.assertEqual(decisions['D-0001']['superseded_by'], 'D-0002')
        self.assertEqual(decisions['D-0002']['supersedes'], 'D-0001')
        self.assertEqual(decisions['D-0002']['title'], 'Monthly invoices, not usage-based billing')
        self.assertIn('Why: The lockfile is pnpm-lock.yaml.', decisions['D-0002']['body'])
        self.assertEqual(sorted(second['paths']), ['docs/decisions/0001-usage-based-billing.md',
                                                   'docs/decisions/0002-monthly-invoices-not-usage-based-billing.md',
                                                   'docs/decisions/README.md'])

    def test_supersedes_must_name_a_current_entry_of_the_same_kind(self) -> None:
        self.accept_rule('Use npm.')
        cid = self.succeed('propose', payload=self.candidate(text='Use pnpm.'))['id']
        self.refuse('accept', cid, '--supersedes', 'R-009')
        self.refuse('accept', cid, '--supersedes', 'D-0001')
        self.assertEqual(self.succeed('pending')[0]['id'], cid)

    def test_a_candidate_can_be_saved_as_the_other_kind_with_new_wording(self) -> None:
        cid = self.succeed('propose', payload=self.candidate(kind='decision', text='We picked pnpm.'))['id']
        out = self.succeed('accept', cid, '--as', 'rule', '--text', 'Use pnpm for every install.')
        self.assertEqual(out['id'], 'R-001')
        self.assertEqual(self.succeed('rules')[0]['text'], 'Use pnpm for every install.')

    def test_the_rule_cap_is_enforced(self) -> None:
        self.write_config(capture={'maxRules': 1})
        self.accept_rule('First rule.')
        cid = self.succeed('propose', payload=self.candidate(text='Second rule.'))['id']
        self.assertIn('maxRules', self.refuse('accept', cid))
        self.assertEqual(self.succeed('pending')[0]['id'], cid)

    def test_a_busy_or_dirty_repository_changes_nothing(self) -> None:  # Review Focus 3
        cid = self.succeed('propose', payload=self.candidate())['id']
        head = self.git('rev-parse', 'HEAD')
        (self.repo / 'AGENTS.md').write_text('hand edit, not committed\n')
        self.assertIn('AGENTS.md', self.refuse('accept', cid))
        self.assertEqual((self.repo / 'AGENTS.md').read_text(), 'hand edit, not committed\n')
        self.assertFalse((self.repo / 'CLAUDE.md').exists())
        (self.repo / 'AGENTS.md').unlink()
        (self.repo / '.git/MERGE_HEAD').write_text('0' * 40)
        self.assertIn('merge', self.refuse('accept', cid))
        self.assertFalse((self.repo / 'AGENTS.md').exists())
        self.assertEqual(self.git('rev-parse', 'HEAD'), head)
        self.assertEqual(self.succeed('pending')[0]['id'], cid)

    def test_a_failed_commit_restores_the_files(self) -> None:
        (self.repo / 'AGENTS.md').write_text('# Agents\n')
        self.git('add', 'AGENTS.md')
        self.git('commit', '-q', '-m', 'agents')
        hook = self.repo / '.git/hooks/pre-commit'
        hook.write_text('#!/bin/sh\nexit 1\n')
        hook.chmod(0o755)
        cid = self.succeed('propose', payload=self.candidate())['id']
        self.assertIn('commit', self.refuse('accept', cid))
        self.assertEqual((self.repo / 'AGENTS.md').read_text(), '# Agents\n')
        self.assertFalse((self.repo / 'CLAUDE.md').exists())
        self.assertEqual(self.git('status', '--porcelain'), '')
        self.assertEqual(self.succeed('pending')[0]['id'], cid)

    def test_commit_none_writes_without_committing(self) -> None:
        self.write_config(capture={'commit': 'none'})
        head = self.git('rev-parse', 'HEAD')
        self.assertIsNone(self.accept_rule('First rule.')['commit'])
        self.assertEqual(self.accept_rule('Second rule.')['id'], 'R-002')
        self.assertEqual(self.git('rev-parse', 'HEAD'), head)

    # Task 7: lint and demote

    def test_lint_is_clean_after_accepts_and_flags_hand_breakage(self) -> None:
        self.assertTrue(self.succeed('lint')['ok'])
        self.accept_rule('Use pnpm.')
        self.accept_decision('Monthly invoices.', ['src/billing/**'])
        self.assertEqual(self.succeed('lint'), {'ok': True, 'problems': []})
        (self.repo / 'docs/decisions/README.md').write_text('# edited by hand\n')
        problems = self.succeed('lint')['problems']
        self.assertEqual([p['path'] for p in problems], ['docs/decisions/README.md'])

    def test_lint_reports_each_kind_of_breakage(self) -> None:
        self.accept_rule('Use pnpm.')
        self.accept_decision('Monthly invoices.', ['src/billing/**'])
        decisions = self.repo / 'docs/decisions'
        (decisions / '0007-copy.md').write_text((decisions / '0001-monthly-invoices.md').read_text())
        (decisions / '0008-odd.md').write_text('---\nid: D-0008\nscope:\n  - a\n---\n')
        (decisions / '0009-lost.md').write_text('---\nid: D-0009\ntitle: Lost\nstatus: active\nsupersedes: D-0042\n---\nBody\n')
        (self.repo / 'CLAUDE.md').write_text('# Claude\n')
        problems = self.succeed('lint')['problems']
        messages = ' | '.join(f"{p['path']}: {p['message']}" for p in problems)
        for expected in ['D-0001', '0008-odd.md', 'D-0042', 'CLAUDE.md']:
            self.assertIn(expected, messages)
        (self.repo / 'AGENTS.md').write_text('<!-- t3o:rules:start -->\n')
        self.assertIn('AGENTS.md', [p['path'] for p in self.succeed('lint')['problems']])

    def test_demote_moves_a_rule_to_a_scoped_decision(self) -> None:
        self.accept_rule('Never touch the legacy importer.')
        self.accept_rule('Use pnpm.')
        out = self.succeed('demote', 'R-001', '--scope', 'src/importer/**')
        self.assertEqual(out['id'], 'D-0001')
        self.assertEqual([r['id'] for r in self.succeed('rules')], ['R-002'])
        self.assertEqual([d['id'] for d in self.succeed('match', '--paths', 'src/importer/a.py')], ['D-0001'])
        self.assertEqual(self.git('log', '-1', '--format=%s'), 'docs(rules): demote R-001 to D-0001')
        self.assertIn('R-001 → demoted to D-0001', (self.repo / 'docs/decisions/RULES-HISTORY.md').read_text())
        self.assertTrue(self.succeed('lint')['ok'])
        self.refuse('demote', 'R-001', '--scope', 'x/**')

if __name__ == '__main__':
    unittest.main()
