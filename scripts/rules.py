#!/usr/bin/env python3
"""Project rules and decisions of one orchestrated project, kept in its own repository.

Rules live in a managed block of the target repository's AGENTS.md, decisions in short files
under docs/decisions/. Candidates wait in a queue outside the repository until the user answers.

Usage: rules.py --project NAME COMMAND [ARGS]. Payloads are one JSON object on stdin.
Prints one JSON value on stdout; on error, exits 1 with "Rules operation failed: <reason>".
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import unicodedata
from typing import Any


PROJECT_NAME = re.compile(r'[a-z0-9][a-z0-9-]*')
DEFAULTS = {'rulesFile': 'AGENTS.md', 'decisionsDir': 'docs/decisions', 'maxRules': 40, 'commit': 'current-branch'}
COMMIT_MODES = {'current-branch', 'none'}
STOP_WORDS = {'the', 'a', 'an', 'and', 'or', 'of', 'to', 'is', 'are',
              've', 'ile', 'bir', 'bu', 'da', 'de', 'icin'}


def config_home() -> Path:
    """`T3O_HOME`, else `~/.t3-orchestration`, the same rule as codex/hooks.mjs."""
    value = os.environ.get('T3O_HOME', '').strip()
    return Path(value).expanduser() if value else Path.home() / '.t3-orchestration'


def relative_setting(capture: dict[str, Any], key: str) -> str:
    value = capture.get(key, DEFAULTS[key])
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f'capture.{key} must be a path inside the repository')
    path = Path(value.strip())
    if path.is_absolute() or '..' in path.parts:
        raise ValueError(f'capture.{key} must be a relative path inside the repository')
    return path.as_posix()


def load_project(home: Path, name: str) -> dict[str, Any]:
    if not PROJECT_NAME.fullmatch(name):
        raise ValueError('The project name must be a lowercase slug')
    try:
        config = json.loads((home / 'config.json').read_text(encoding='utf-8'))
    except FileNotFoundError:
        raise ValueError(f'No config at {home / "config.json"}') from None
    projects = config.get('projects') if isinstance(config, dict) else None
    project = next((entry for entry in projects or [] if isinstance(entry, dict) and entry.get('name') == name), None)
    if project is None:
        raise ValueError(f'No project named {name} in {home / "config.json"}')

    enable = f'set "repoPath" for {name} in {home / "config.json"} to the target repository to enable capture'
    repo_path = project.get('repoPath')
    if not isinstance(repo_path, str) or not repo_path.strip():
        raise ValueError(f'Project rules capture is off: {enable}')
    repo = Path(repo_path).expanduser()
    if not repo.is_dir():
        raise ValueError(f'repoPath {repo} does not exist: {enable}')
    inside = subprocess.run(['git', '-C', str(repo), 'rev-parse', '--is-inside-work-tree'],
                            capture_output=True, text=True, check=False)
    if inside.returncode != 0 or inside.stdout.strip() != 'true':
        raise ValueError(f'repoPath {repo} is not a git work tree: {enable}')

    capture = project.get('capture') or {}
    if not isinstance(capture, dict):
        raise ValueError('capture must be an object')
    max_rules = capture.get('maxRules', DEFAULTS['maxRules'])
    if isinstance(max_rules, bool) or not isinstance(max_rules, int) or not 1 <= max_rules <= 200:
        raise ValueError('capture.maxRules must be a whole number from 1 to 200')
    commit = capture.get('commit', DEFAULTS['commit'])
    if commit not in COMMIT_MODES:
        raise ValueError(f'capture.commit must be one of {", ".join(sorted(COMMIT_MODES))}')

    rules_file = relative_setting(capture, 'rulesFile')
    decisions_dir = relative_setting(capture, 'decisionsDir')
    state = home / 'projects' / name
    return {
        'name': name, 'repo': repo, 'rules_file': repo / rules_file, 'decisions_dir': repo / decisions_dir,
        'rules_file_name': rules_file, 'decisions_dir_name': decisions_dir,
        'max_rules': max_rules, 'commit': commit,
        'queue': state / 'rule-candidates.json', 'lock': state / 'rules.lock',
    }


def normalize(text: str) -> str:
    """Folds case the same way for Turkish and English, drops accents and punctuation."""
    # Python lowercases "İ" to "i̇" and keeps "ı", so both Turkish i's are folded first.
    text = text.replace('İ', 'i').replace('I', 'i').replace('ı', 'i')
    text = unicodedata.normalize('NFKD', text.casefold())
    text = ''.join(character for character in text if not unicodedata.combining(character))
    return re.sub(r'[\W_]+', ' ', text).strip()


def fingerprint(text: str) -> str:
    return hashlib.sha256(normalize(text).encode('utf-8')).hexdigest()


def tokens(text: str) -> list[str]:
    return [token for token in normalize(text).split() if token not in STOP_WORDS]


def status(project: dict[str, Any]) -> dict[str, Any]:
    return {
        'repo': str(project['repo']), 'rulesFile': project['rules_file_name'],
        'decisionsDir': project['decisions_dir_name'], 'rules': 0, 'decisions': 0, 'pending': 0,
    }


def dispatch(args: argparse.Namespace) -> Any:
    if args.command == 'normalize':
        return {'normalized': normalize(args.text), 'fingerprint': fingerprint(args.text), 'tokens': tokens(args.text)}
    project = load_project(config_home(), args.project)
    if args.command == 'status':
        return status(project)
    raise ValueError(f'Unknown command {args.command}')


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--project', required=True, help='Project name in config.json')
    commands = parser.add_subparsers(dest='command', required=True, metavar='COMMAND')
    commands.add_parser('status', help='Configured paths and counts')
    # Debug and test commands, hidden from --help.
    commands.add_parser('normalize').add_argument('text')
    return parser


def main() -> None:
    args = build_parser().parse_args()
    print(json.dumps(dispatch(args), ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(f'Rules operation failed: {error}', file=sys.stderr)
        sys.exit(1)
