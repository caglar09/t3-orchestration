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
import tempfile
import unicodedata
from typing import Any


PROJECT_NAME = re.compile(r'[a-z0-9][a-z0-9-]*')
DEFAULTS = {'rulesFile': 'AGENTS.md', 'decisionsDir': 'docs/decisions', 'maxRules': 40, 'commit': 'current-branch'}
COMMIT_MODES = {'current-branch', 'none'}
START_MARKER = '<!-- t3o:rules:start'
START_LINE = '<!-- t3o:rules:start — managed by t3-orchestration (scripts/rules.py). Keep the ids. -->'
END_LINE = '<!-- t3o:rules:end -->'
RULES_HEADING = '## Project rules'
NO_RULES = '- (none yet)'
RULE_LINE = re.compile(r'- (R-\d{3,}): (.+?)(?: \((D-\d{4,})\))?')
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


def write_atomic(path: Path, content: str, mode: int = 0o644) -> None:
    """Replaces the file in one step, keeping an existing file's permissions."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        mode = path.stat().st_mode & 0o777
    descriptor, temporary = tempfile.mkstemp(prefix='.t3o-rules-', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8') as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding='utf-8')
    except FileNotFoundError:
        return ''


def block_bounds(lines: list[str]) -> tuple[int, int] | None:
    """Line indexes of the start and end markers, or None without a block; refuses a broken one."""
    starts = [index for index, line in enumerate(lines) if line.strip().startswith(START_MARKER)]
    ends = [index for index, line in enumerate(lines) if line.strip() == END_LINE]
    if not starts and not ends:
        return None
    if len(starts) != 1 or len(ends) != 1 or ends[0] < starts[0]:
        raise ValueError('The t3o rules block has a missing, repeated or misplaced marker; fix it by hand, '
                         f'it must start with "{START_MARKER}" and end with "{END_LINE}"')
    return starts[0], ends[0]


def parse_rules(text: str) -> list[dict[str, Any]]:
    lines = text.split('\n')
    bounds = block_bounds(lines)
    if bounds is None:
        return []
    rules: list[dict[str, Any]] = []
    in_pointer = False
    for line in lines[bounds[0] + 1:bounds[1]]:
        stripped = line.strip()
        if in_pointer or stripped.startswith('Decisions:'):
            # The pointer paragraph to the decisions index ends the block's content.
            in_pointer = True
            continue
        if not stripped or stripped in (RULES_HEADING, NO_RULES):
            continue
        match = RULE_LINE.fullmatch(stripped)
        if match is None:
            raise ValueError(f'Unexpected line in the t3o rules block: "{stripped[:80]}"')
        rules.append({'id': match.group(1), 'text': match.group(2), 'ref': match.group(3)})
    ids = [rule['id'] for rule in rules]
    duplicates = sorted({rule_id for rule_id in ids if ids.count(rule_id) > 1})
    if duplicates:
        raise ValueError(f'The t3o rules block repeats {", ".join(duplicates)}; fix it by hand')
    return rules


def rule_line(rule: dict[str, Any]) -> str:
    text = rule['text']
    if not isinstance(text, str) or not text.strip() or '\n' in text or '<!--' in text:
        raise ValueError('A rule is one line of text')
    ref = f" ({rule['ref']})" if rule.get('ref') else ''
    return f"- {rule['id']}: {text.strip()}{ref}"


def render_agents(text: str, rules: list[dict[str, Any]], decisions_dir: str) -> str:
    """The file with its managed block replaced, or appended when it has none."""
    parse_rules(text)  # A block that cannot be read is never rewritten, so no line is lost.
    block = [START_LINE, RULES_HEADING, '']
    block += [rule_line(rule) for rule in rules] or [NO_RULES]
    block += ['', f'Decisions: `{decisions_dir}/README.md`. Before changing files, read the decisions whose scope',
              'matches them.', END_LINE]
    lines = text.split('\n')
    bounds = block_bounds(lines)
    if bounds is not None:
        return '\n'.join(lines[:bounds[0]] + block + lines[bounds[1] + 1:])
    before = text.rstrip('\n')
    return ('\n'.join(block) if not before else before + '\n\n' + '\n'.join(block)) + '\n'


def ensure_claude_import(repo: Path, rules_file: str) -> Path | None:
    """Makes CLAUDE.md import the rules file; returns the path it wrote, or None."""
    claude = repo / 'CLAUDE.md'
    rules_path = repo / rules_file
    # A CLAUDE.md that links to AGENTS.md already gives Claude the block.
    if claude.exists() and rules_path.exists() and claude.resolve() == rules_path.resolve():
        return None
    line = f'@{rules_file}'
    current = read_text(claude)
    if any(existing.strip() == line for existing in current.split('\n')):
        return None
    write_atomic(claude, f'{current.rstrip(chr(10))}\n\n{line}\n' if current.strip() else f'{line}\n')
    return claude


def read_payload() -> Any:
    raw = sys.stdin.read(65537)
    if len(raw) > 65536:
        raise ValueError('Payload exceeds 64 KiB')
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        raise ValueError('Expected one JSON object on stdin') from None


def current_rules(project: dict[str, Any]) -> list[dict[str, Any]]:
    return parse_rules(read_text(project['rules_file']))


def status(project: dict[str, Any]) -> dict[str, Any]:
    return {
        'repo': str(project['repo']), 'rulesFile': project['rules_file_name'],
        'decisionsDir': project['decisions_dir_name'], 'rules': len(current_rules(project)), 'decisions': 0, 'pending': 0,
    }


def dispatch(args: argparse.Namespace) -> Any:
    if args.command == 'normalize':
        return {'normalized': normalize(args.text), 'fingerprint': fingerprint(args.text), 'tokens': tokens(args.text)}
    project = load_project(config_home(), args.project)
    if args.command == 'status':
        return status(project)
    if args.command == 'rules':
        return current_rules(project)
    if args.command == 'render-test':
        payload = read_payload()
        text = read_text(project['rules_file'])
        rendered = render_agents(text, payload['rules'], project['decisions_dir_name'])
        write_atomic(project['rules_file'], rendered)
        ensure_claude_import(project['repo'], project['rules_file_name'])
        return {'ok': True}
    raise ValueError(f'Unknown command {args.command}')


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--project', required=True, help='Project name in config.json')
    commands = parser.add_subparsers(dest='command', required=True, metavar='COMMAND')
    commands.add_parser('status', help='Configured paths and counts')
    commands.add_parser('rules', help='The rules in the managed block')
    # Debug and test commands, hidden from --help.
    commands.add_parser('normalize').add_argument('text')
    commands.add_parser('render-test')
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
