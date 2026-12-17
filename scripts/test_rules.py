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


if __name__ == '__main__':
    unittest.main()
