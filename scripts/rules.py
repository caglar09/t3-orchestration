#!/usr/bin/env python3
"""Project rules and decisions of one orchestrated project, kept in its own repository.

Rules live in a managed block of the target repository's AGENTS.md, decisions in short files
under docs/decisions/. Candidates wait in a queue outside the repository until the user answers.

Usage: rules.py --project NAME COMMAND [ARGS]. Payloads are one JSON object on stdin.
Prints one JSON value on stdout; on error, exits 1 with "Rules operation failed: <reason>".
"""

from __future__ import annotations

import argparse
import contextlib
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import unicodedata
from typing import Any, Iterator


PROJECT_NAME = re.compile(r'[a-z0-9][a-z0-9-]*')
DEFAULTS = {'rulesFile': 'AGENTS.md', 'decisionsDir': 'docs/decisions', 'maxRules': 40, 'commit': 'current-branch'}
COMMIT_MODES = {'current-branch', 'none'}
START_MARKER = '<!-- t3o:rules:start'
START_LINE = '<!-- t3o:rules:start — managed by t3-orchestration (scripts/rules.py). Keep the ids. -->'
END_LINE = '<!-- t3o:rules:end -->'
RULES_HEADING = '## Project rules'
NO_RULES = '- (none yet)'
DECISION_ID = re.compile(r'D-\d{4,}')
DECISION_FIELDS = ['id', 'title', 'status', 'date', 'scope', 'tags', 'source', 'supersedes', 'superseded_by']
LIST_FIELDS = {'scope', 'tags'}
STATUSES = {'active', 'superseded'}
INDEX_FILE = 'README.md'
HISTORY_FILE = 'RULES-HISTORY.md'
FRONTMATTER_LINE = re.compile(r'([a-z_]+):(?: (.*))?')
RULE_LINE = re.compile(r'- (R-\d{3,}): (.+?)(?: \((D-\d{4,})\))?')
KINDS = {'rule', 'decision'}
ORIGINS = {'coordinator', 'memory'}
SOURCE_PREFIXES = ('t3-thread://v1/', 'https://', 'file://')
BUSY_STATES = {'rebase-merge': 'a rebase', 'rebase-apply': 'a rebase or am', 'MERGE_HEAD': 'a merge',
               'CHERRY_PICK_HEAD': 'a cherry-pick', 'REVERT_HEAD': 'a revert'}
RULE_ID = re.compile(r'R-\d{3,}')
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


def claude_import(repo: Path, rules_file: str) -> str | None:
    """CLAUDE.md's new content with an import of the rules file, or None when it needs none."""
    claude = repo / 'CLAUDE.md'
    rules_path = repo / rules_file
    # A CLAUDE.md that links to AGENTS.md already gives Claude the block.
    if claude.exists() and rules_path.exists() and claude.resolve() == rules_path.resolve():
        return None
    line = f'@{rules_file}'
    current = read_text(claude)
    if any(existing.strip() == line for existing in current.split('\n')):
        return None
    return f'{current.rstrip(chr(10))}\n\n{line}\n' if current.strip() else f'{line}\n'


def ensure_claude_import(repo: Path, rules_file: str) -> Path | None:
    """Makes CLAUDE.md import the rules file; returns the path it wrote, or None."""
    content = claude_import(repo, rules_file)
    if content is None:
        return None
    write_atomic(repo / 'CLAUDE.md', content)
    return repo / 'CLAUDE.md'

def parse_value(raw: str | None) -> Any:
    raw = (raw or '').strip()
    if raw in ('', 'null'):
        return None
    if raw.startswith('[') and raw.endswith(']'):
        return [item.strip() for item in raw[1:-1].split(',') if item.strip()]
    return raw


def parse_decision(text: str) -> dict[str, Any]:
    """Reads the small frontmatter subset that render_decision writes: scalars and inline lists."""
    lines = text.split('\n')
    if lines[0] != '---' or '---' not in lines[1:]:
        raise ValueError('no frontmatter between --- lines')
    end = lines.index('---', 1)
    fields: dict[str, Any] = {}
    for line in lines[1:end]:
        match = FRONTMATTER_LINE.fullmatch(line)
        if match is None or match.group(1) not in DECISION_FIELDS:
            raise ValueError(f'frontmatter line outside the supported subset: "{line[:60]}"')
        if match.group(1) in fields:
            raise ValueError(f'frontmatter repeats {match.group(1)}')
        fields[match.group(1)] = parse_value(match.group(2))
    decision = {field: fields.get(field) for field in DECISION_FIELDS}
    for field in LIST_FIELDS:
        value = decision[field]
        decision[field] = [] if value is None else value if isinstance(value, list) else [value]
    if not isinstance(decision['id'], str) or not DECISION_ID.fullmatch(decision['id']):
        raise ValueError('id must look like D-0001')
    if not isinstance(decision['title'], str):
        raise ValueError('title is required')
    if decision['status'] not in STATUSES:
        raise ValueError('status must be active or superseded')
    decision['body'] = '\n'.join(lines[end + 1:]).strip('\n')
    return decision


def scalar(value: Any, field: str) -> str:
    if value is None:
        return ''
    if not isinstance(value, str) or '\n' in value or value.startswith('['):
        raise ValueError(f'{field} must be one line of text')
    return value


def render_decision(decision: dict[str, Any]) -> str:
    lines = ['---']
    for field in DECISION_FIELDS:
        value = decision.get(field)
        if field in LIST_FIELDS:
            items = value or []
            if not isinstance(items, list) or any(not isinstance(item, str) or not item.strip() or
                                                  set(item) & set(',[]\n') for item in items):
                raise ValueError(f'{field} must be a list of short strings without commas or brackets')
            lines.append(f'{field}: [{", ".join(item.strip() for item in items)}]')
        elif field in ('supersedes', 'superseded_by'):
            if value:
                lines.append(f'{field}: {scalar(value, field)}')
        else:
            lines.append(f'{field}: {scalar(value, field)}'.rstrip())
    body = decision.get('body') or ''
    if not isinstance(body, str):
        raise ValueError('body must be text')
    lines += ['---', body.strip('\n')]
    return '\n'.join(lines) + '\n'


def list_decisions(directory: Path, base: Path | None = None) -> list[dict[str, Any]]:
    """Every decision file in the folder, ordered by id; `path` is relative to `base`."""
    decisions = []
    if not directory.is_dir():
        return decisions
    for path in sorted(directory.glob('*.md')):
        if path.name in (INDEX_FILE, HISTORY_FILE):
            continue
        try:
            decision = parse_decision(path.read_text(encoding='utf-8'))
        except ValueError as error:
            raise ValueError(f'{path.name}: {error}; run lint and fix it by hand') from None
        decision['path'] = path.relative_to(base).as_posix() if base else path.name
        decision['file'] = path.name
        decisions.append(decision)
    return sorted(decisions, key=lambda decision: id_number(decision['id']))


def id_number(entry_id: str) -> int:
    return int(entry_id.split('-', 1)[1])


def next_id(prefix: str, existing: list[str], width: int) -> str:
    numbers = [id_number(entry_id) for entry_id in existing if entry_id.startswith(f'{prefix}-')]
    return f'{prefix}-{max(numbers, default=0) + 1:0{width}d}'


def slug(title: str) -> str:
    return normalize(title).replace(' ', '-')[:50].strip('-') or 'decision'


def decision_file_name(decision: dict[str, Any]) -> str:
    return f"{decision['id'].split('-', 1)[1]}-{slug(decision['title'])}.md"


def render_index(decisions: list[dict[str, Any]]) -> str:
    def title(decision: dict[str, Any]) -> str:
        return decision['title'].replace('[', '\\[').replace(']', '\\]')

    active = [d for d in decisions if d['status'] == 'active']
    superseded = [d for d in decisions if d['status'] != 'active']
    lines = ['# Decisions', '',
             'Generated by t3-orchestration (scripts/rules.py) from the files in this folder. Do not edit it by hand.',
             '', '## Active', '']
    for decision in active:
        scope = f" — {', '.join(decision['scope'])}" if decision['scope'] else ''
        lines.append(f"- [{decision['id']}]({decision['file']}) {title(decision)}{scope}")
    if not active:
        lines.append('- (none)')
    lines += ['', '## Superseded', '']
    for decision in superseded:
        lines.append(f"- {decision['id']} → {decision.get('superseded_by') or '?'}: {title(decision)}")
    if not superseded:
        lines.append('- (none)')
    return '\n'.join(lines) + '\n'


def write_index(directory: Path, decisions: list[dict[str, Any]]) -> None:
    write_atomic(directory / INDEX_FILE, render_index(decisions))


def history_with(current: str, line: str) -> str:
    """RULES-HISTORY.md with one more line; a new file starts with a short header."""
    if not current.strip():
        current = '# Replaced project rules\n\nRules that left the AGENTS.md block, kept for the record.\n\n'
        return f'{current}- {line.strip()}\n'
    return f"{current.rstrip(chr(10))}\n- {line.strip()}\n"


def append_history(directory: Path, line: str) -> None:
    path = directory / HISTORY_FILE
    write_atomic(path, history_with(read_text(path), line))

def glob_regex(pattern: str) -> re.Pattern[str]:
    parts = []
    index = 0
    while index < len(pattern):
        if pattern.startswith('**/', index):
            parts.append('(?:.*/)?')
            index += 3
        elif pattern.startswith('**', index):
            parts.append('.*')
            index += 2
        elif pattern[index] == '*':
            parts.append('[^/]*')
            index += 1
        elif pattern[index] == '?':
            parts.append('[^/]')
            index += 1
        else:
            parts.append(re.escape(pattern[index]))
            index += 1
    return re.compile(''.join(parts))


def clean_path(path: str) -> str:
    path = path.strip().replace('\\', '/')
    while path.startswith('./'):
        path = path[2:]
    return path


def glob_match(pattern: str, path: str) -> bool:
    """Repository-relative POSIX paths: `**` any depth, `*` within a segment, `?` one character.

    A pattern ending in `/` matches everything below it; a path ending in `/` is a folder and
    matches the patterns that point inside it.
    """
    pattern, path = clean_path(pattern), clean_path(path)
    if not pattern or not path:
        return False
    if pattern.endswith('/'):
        pattern += '**'
    if path.endswith('/'):
        folder = path
        literal = re.split(r'[*?]', pattern, maxsplit=1)[0]
        if literal.startswith(folder):
            return True
        path = folder.rstrip('/')
    if pattern.endswith('/**') and path == pattern[:-3]:
        return True
    return glob_regex(pattern).fullmatch(path) is not None


def rank(query: str, docs: list[dict[str, Any]], limit: int) -> list[dict[str, Any]]:
    """Okapi BM25 (k1 1.2, b 0.75) over each document's `search` text; drops documents scoring 0."""
    query_tokens = list(dict.fromkeys(tokens(query)))
    corpus = [tokens(doc.get('search', doc.get('text', ''))) for doc in docs]
    if not query_tokens or not corpus:
        return []
    count = len(corpus)
    average = sum(len(words) for words in corpus) / count or 1
    frequency = {token: sum(1 for words in corpus if token in words) for token in query_tokens}
    ranked = []
    for doc, words in zip(docs, corpus):
        score = 0.0
        for token in query_tokens:
            occurrences = words.count(token)
            if not occurrences:
                continue
            idf = math.log(1 + (count - frequency[token] + 0.5) / (frequency[token] + 0.5))
            score += idf * occurrences * 2.2 / (occurrences + 1.2 * (0.25 + 0.75 * len(words) / average))
        if score > 0:
            ranked.append({**{key: value for key, value in doc.items() if key != 'search'}, 'score': round(score, 3)})
    ranked.sort(key=lambda entry: -entry['score'])
    return ranked[:limit]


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


def current_decisions(project: dict[str, Any], include_inactive: bool = True) -> list[dict[str, Any]]:
    decisions = list_decisions(project['decisions_dir'], project['repo'])
    return decisions if include_inactive else [d for d in decisions if d['status'] == 'active']



def entries(project: dict[str, Any], include_inactive: bool = False,
            queue: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Everything search looks at: rules, decisions (active unless asked) and waiting candidates."""
    found = [{'id': rule['id'], 'kind': 'rule', 'text': rule['text'], 'scope': [], 'search': rule['text']}
             for rule in current_rules(project)]
    for decision in current_decisions(project, include_inactive):
        found.append({'id': decision['id'], 'kind': 'decision', 'text': decision['title'], 'scope': decision['scope'],
                      'path': decision['path'], 'status': decision['status'],
                      'search': ' '.join([decision['title'], decision['body'], *decision['tags']])})
    for candidate in pending(queue if queue is not None else load_queue(project['queue'])):
        found.append({'id': candidate['id'], 'kind': 'candidate', 'text': candidate['text'], 'scope': candidate['scope'],
                      'search': ' '.join([candidate['text'], candidate.get('reason', ''), *candidate['tags']])})
    return found


def matching_decisions(project: dict[str, Any], paths: list[str]) -> list[dict[str, Any]]:
    return [{'id': d['id'], 'title': d['title'], 'path': d['path'], 'scope': d['scope']}
            for d in current_decisions(project, include_inactive=False)
            if any(glob_match(pattern, path) for pattern in d['scope'] for path in paths)]


def recall(fixture: Path) -> dict[str, Any]:
    data = json.loads(fixture.read_text(encoding='utf-8'))
    docs = [{'id': entry['id'], 'kind': entry['kind'], 'text': entry['text'], 'search': entry['text']}
            for entry in data['entries']]
    misses = [item['query'] for item in data['queries']
              if item['expected'] not in [hit['id'] for hit in rank(item['query'], docs, 3)]]
    total = len(data['queries'])
    return {'top3': round((total - len(misses)) / total, 4) if total else 0.0, 'misses': misses}



def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


@contextlib.contextmanager
def locked(project: dict[str, Any]) -> Iterator[None]:
    """One lock per project around the queue and the repository writes."""
    project['lock'].parent.mkdir(parents=True, exist_ok=True)
    with project['lock'].open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def load_queue(path: Path) -> dict[str, Any]:
    try:
        queue = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {'version': 1, 'candidates': []}
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise ValueError(f'{path} is not valid JSON; fix or move it, it is left as it is') from None
    if not isinstance(queue, dict) or not isinstance(queue.get('candidates'), list) or \
            not all(isinstance(candidate, dict) for candidate in queue['candidates']):
        raise ValueError(f'{path} does not hold a candidate list; fix or move it, it is left as it is')
    return queue


def save_queue(path: Path, queue: dict[str, Any]) -> None:
    write_atomic(path, json.dumps(queue, ensure_ascii=False, indent=2) + '\n', mode=0o600)


def string_list(payload: dict[str, Any], key: str) -> list[str]:
    value = payload.get(key) or []
    if not isinstance(value, list) or any(not isinstance(item, str) or not item.strip() or len(item) > 200 for item in value):
        raise ValueError(f'{key} must be a list of strings')
    return [item.strip() for item in value]


def candidate_from(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError('Expected one JSON object on stdin')
    kind = payload.get('kind')
    if kind not in KINDS:
        raise ValueError('kind must be rule or decision')
    text = payload.get('text')
    if not isinstance(text, str) or not text.strip() or len(text.strip()) > 300:
        raise ValueError('text must be 1 to 300 characters')
    if kind == 'rule' and '\n' in text.strip():
        raise ValueError('A rule is one sentence on one line')
    reason = payload.get('reason') or ''
    if not isinstance(reason, str) or len(reason) > 1000:
        raise ValueError('reason must be text of at most 1000 characters')
    source = payload.get('source')
    if not isinstance(source, str) or not source.startswith(SOURCE_PREFIXES) or len(source) > 2000:
        raise ValueError('A traceable source is required (t3-thread://v1/..., https://... or file://...)')
    origin = payload.get('origin', 'coordinator')
    if origin not in ORIGINS:
        raise ValueError('origin must be coordinator or memory')
    return {'kind': kind, 'text': text.strip(), 'reason': reason.strip(), 'scope': string_list(payload, 'scope'),
            'tags': string_list(payload, 'tags'), 'source': source, 'origin': origin}


def duplicate_of(project: dict[str, Any], queue: dict[str, Any], print_: str) -> str | None:
    """The id of an entry with the same normalized text: a rule, an active decision or a candidate."""
    for rule in current_rules(project):
        if fingerprint(rule['text']) == print_:
            return f"saved as {rule['id']}"
    for decision in current_decisions(project, include_inactive=False):
        first_paragraph = decision['body'].split('\n\n', 1)[0]
        if print_ in (fingerprint(decision['title']), fingerprint(first_paragraph)):
            return f"saved as {decision['id']}"
    for candidate in queue['candidates']:
        if candidate.get('fingerprint') != print_:
            continue
        if candidate.get('status') == 'pending':
            return f"waiting as {candidate['id']}"
        if candidate.get('status') == 'rejected':
            return f"the user said no to it: rejected {candidate['id']}"
    return None


def propose(project: dict[str, Any], payload: Any) -> dict[str, Any]:
    candidate = candidate_from(payload)
    queue = load_queue(project['queue'])
    print_ = fingerprint(candidate['text'])
    duplicate = duplicate_of(project, queue, print_)
    if duplicate:
        raise ValueError(f'Not proposed, already {duplicate}')
    similar = [{key: hit[key] for key in ('id', 'kind', 'text', 'score')}
               for hit in rank(candidate['text'], entries(project, queue=queue), 3)]
    existing = {entry.get('id') for entry in queue['candidates']}
    candidate_id = f'c-{secrets.token_hex(4)}'
    while candidate_id in existing:
        candidate_id = f'c-{secrets.token_hex(4)}'
    queue['candidates'].append({'id': candidate_id, **candidate, 'status': 'pending', 'createdAt': now(),
                                'askedAt': None, 'fingerprint': print_, 'similar': similar})
    save_queue(project['queue'], queue)
    return {'id': candidate_id, 'status': 'pending', 'similar': similar}


def find_candidate(queue: dict[str, Any], candidate_id: str, pending_only: bool = True) -> dict[str, Any]:
    for candidate in queue['candidates']:
        if candidate.get('id') == candidate_id:
            if pending_only and candidate.get('status') != 'pending':
                raise ValueError(f"{candidate_id} is already {candidate.get('status')}")
            return candidate
    raise ValueError(f'No candidate {candidate_id}')


def pending(queue: dict[str, Any]) -> list[dict[str, Any]]:
    waiting = [candidate for candidate in queue['candidates'] if candidate.get('status') == 'pending']
    return sorted(waiting, key=lambda candidate: candidate.get('createdAt') or '')



def git(repo: Path, *arguments: str) -> subprocess.CompletedProcess:
    return subprocess.run(['git', '-C', str(repo), *arguments], capture_output=True, text=True, check=False)


def repo_busy(repo: Path) -> str | None:
    """Why the repository cannot take a commit now, or None."""
    for name, state in BUSY_STATES.items():
        result = git(repo, 'rev-parse', '--git-path', name)
        if result.returncode == 0 and (repo / result.stdout.strip()).exists():
            return f'the repository is in the middle of {state}; finish it first'
    return None


def relative(project: dict[str, Any], path: Path) -> str:
    return path.relative_to(project['repo']).as_posix()


def commit_paths(repo: Path, paths: list[Path], message: str, mode: str) -> str | None:
    """Commits only these paths on the checked-out branch; never pushes, never skips hooks."""
    if mode == 'none':
        return None
    names = [str(path) for path in paths]
    added = git(repo, 'add', '--', *names)
    if added.returncode != 0:
        raise ValueError(f'git add failed: {added.stderr.strip()[:300]}')
    committed = git(repo, 'commit', '--only', '-q', '-m', message, '--', *names)
    if committed.returncode != 0:
        raise ValueError(f'git commit failed: {(committed.stderr or committed.stdout).strip()[:300]}')
    return git(repo, 'rev-parse', 'HEAD').stdout.strip()


def apply_changes(project: dict[str, Any], changes: dict[Path, str], message: str) -> str | None:
    """Writes the files and commits them, or changes nothing and says why.

    Checks first that the repository is not mid-merge/rebase and, when committing, that none of
    these files has uncommitted changes. A failed write or commit puts every file back.
    """
    repo = project['repo']
    busy = repo_busy(repo)
    if busy:
        raise ValueError(f'Nothing saved: {busy}')
    paths = sorted(changes)
    if project['commit'] != 'none':
        dirty = git(repo, 'status', '--porcelain', '--', *[str(path) for path in paths])
        if dirty.returncode != 0:
            raise ValueError(f'git status failed: {dirty.stderr.strip()[:300]}')
        if dirty.stdout.strip():
            names = ', '.join(line[3:] for line in dirty.stdout.splitlines())
            raise ValueError(f'Nothing saved: {names} has uncommitted changes; commit or discard them first')
    originals = {path: (path.read_text(encoding='utf-8') if path.exists() else None) for path in paths}
    try:
        for path in paths:
            write_atomic(path, changes[path])
        return commit_paths(repo, paths, message, project['commit'])
    except (ValueError, OSError):
        git(repo, 'reset', '-q', '--', *[str(path) for path in paths])
        for path, original in originals.items():
            if original is None:
                path.unlink(missing_ok=True)
            else:
                write_atomic(path, original)
        raise


def used_rule_ids(project: dict[str, Any], rules: list[dict[str, Any]]) -> list[str]:
    """Ids in the block and in the history, so a replaced id is never given out again."""
    history = read_text(project['decisions_dir'] / HISTORY_FILE)
    return [rule['id'] for rule in rules] + RULE_ID.findall(history)


def today() -> str:
    return datetime.now(timezone.utc).date().isoformat()


def decision_title(text: str) -> str:
    first = re.split(r'(?<=[.!?])\s', text.strip(), maxsplit=1)[0].rstrip('.!? ')
    return first[:80].rstrip() or text.strip()[:80]


def with_rule_block(project: dict[str, Any], changes: dict[Path, str], rules: list[dict[str, Any]]) -> None:
    """Adds AGENTS.md with its block and the CLAUDE.md import to the changes."""
    text = read_text(project['rules_file'])
    changes[project['rules_file']] = render_agents(text, rules, project['decisions_dir_name'])
    content = claude_import(project['repo'], project['rules_file_name'])
    if content is not None:
        changes[project['repo'] / 'CLAUDE.md'] = content


def accept(project: dict[str, Any], candidate_id: str, as_kind: str | None, supersedes: str | None,
           text: str | None, title: str | None) -> dict[str, Any]:
    queue = load_queue(project['queue'])
    candidate = find_candidate(queue, candidate_id)
    kind = as_kind or candidate['kind']
    text = (text or candidate['text']).strip()
    changes: dict[Path, str] = {}
    decisions_dir = project['decisions_dir']

    if kind == 'rule':
        if '\n' in text:
            raise ValueError('A rule is one sentence on one line; pass --text')
        rules = current_rules(project)
        if supersedes and not any(rule['id'] == supersedes for rule in rules):
            raise ValueError(f'{supersedes} is not a current rule')
        new_id = next_id('R', used_rule_ids(project, rules), 3)
        if supersedes:
            old = next(rule for rule in rules if rule['id'] == supersedes)
            rules = [rule for rule in rules if rule['id'] != supersedes]
            history = read_text(decisions_dir / HISTORY_FILE)
            line = f"{supersedes} → replaced by {new_id} on {today()}: {old['text']}"
            changes[decisions_dir / HISTORY_FILE] = history_with(history, line)
        if len(rules) + 1 > project['max_rules']:
            raise ValueError(f"The rules block is full (maxRules {project['max_rules']}); demote a rule to a decision "
                             'or merge two before adding one')
        rules.append({'id': new_id, 'text': text, 'ref': None})
        with_rule_block(project, changes, rules)
        message = f'docs(rules): replace {supersedes} with {new_id}' if supersedes else f'docs(rules): add {new_id}'
    else:
        decisions = current_decisions(project)
        if supersedes and not any(d['id'] == supersedes and d['status'] == 'active' for d in decisions):
            raise ValueError(f'{supersedes} is not an active decision')
        new_id = next_id('D', [d['id'] for d in decisions], 4)
        body = text + (f"\n\nWhy: {candidate['reason']}" if candidate.get('reason') else '')
        decision = {'id': new_id, 'title': (title or decision_title(text)).strip(), 'status': 'active',
                    'date': today(), 'scope': candidate['scope'], 'tags': candidate['tags'],
                    'source': candidate['source'], 'supersedes': supersedes, 'superseded_by': None, 'body': body}
        decision['file'] = decision_file_name(decision)
        decision['path'] = relative(project, decisions_dir / decision['file'])
        changes[decisions_dir / decision['file']] = render_decision(decision)
        if supersedes:
            old = next(d for d in decisions if d['id'] == supersedes)
            old.update(status='superseded', superseded_by=new_id)
            changes[decisions_dir / old['file']] = render_decision(old)
        changes[decisions_dir / INDEX_FILE] = render_index(decisions + [decision])
        if block_bounds(read_text(project['rules_file']).split('\n')) is None:
            # The block's pointer is how agents outside t3-orchestration find the decisions.
            with_rule_block(project, changes, current_rules(project))
        message = f'docs(decisions): replace {supersedes} with {new_id}' if supersedes else f'docs(decisions): add {new_id}'

    commit = apply_changes(project, changes, message)
    candidate.update(status='accepted', savedAs=new_id, answeredAt=now())
    save_queue(project['queue'], queue)
    return {'id': new_id, 'paths': sorted(relative(project, path) for path in changes), 'commit': commit}



def lint(project: dict[str, Any]) -> dict[str, Any]:
    """Reports what a hand edit broke; changes nothing."""
    problems: list[dict[str, str]] = []

    def problem(path: Path, message: str) -> None:
        problems.append({'path': relative(project, path), 'message': message})

    rules_text = read_text(project['rules_file'])
    rules: list[dict[str, Any]] = []
    has_block = False
    try:
        rules = parse_rules(rules_text)
        has_block = block_bounds(rules_text.split('\n')) is not None
    except ValueError as error:
        problem(project['rules_file'], str(error))
    if len(rules) > project['max_rules']:
        problem(project['rules_file'], f"{len(rules)} rules, above maxRules {project['max_rules']}")

    directory = project['decisions_dir']
    decisions = []
    for path in sorted(directory.glob('*.md')) if directory.is_dir() else []:
        if path.name in (INDEX_FILE, HISTORY_FILE):
            continue
        try:
            decision = parse_decision(path.read_text(encoding='utf-8'))
        except ValueError as error:
            problem(path, str(error))
            continue
        decision['file'] = path.name
        decisions.append(decision)
    by_id: dict[str, dict[str, Any]] = {}
    for decision in decisions:
        if decision['id'] in by_id:
            problem(directory / decision['file'], f"repeats {decision['id']} of {by_id[decision['id']]['file']}")
        else:
            by_id[decision['id']] = decision
    for decision in decisions:
        path = directory / decision['file']
        for field, mirror in (('supersedes', 'superseded_by'), ('superseded_by', 'supersedes')):
            target = decision.get(field)
            if not target:
                continue
            if target not in by_id:
                problem(path, f'{field} names {target}, which does not exist')
            elif by_id[target].get(mirror) != decision['id']:
                problem(path, f"{field} {target}, but {target} has no {mirror}: {decision['id']}")
        if decision['status'] == 'superseded' and not decision.get('superseded_by'):
            problem(path, 'superseded without superseded_by')
    index = directory / INDEX_FILE
    if decisions and len(by_id) == len(decisions) and read_text(index) != render_index(
            sorted(decisions, key=lambda decision: id_number(decision['id']))):
        problem(index, 'differs from the generated index; it is rewritten on the next accept')
    for rule in rules:
        if rule['ref'] and rule['ref'] not in by_id:
            problem(project['rules_file'], f"{rule['id']} refers to {rule['ref']}, which does not exist")
    if has_block and claude_import(project['repo'], project['rules_file_name']) is not None:
        problem(project['repo'] / 'CLAUDE.md', f"does not import {project['rules_file_name']} (@{project['rules_file_name']})")
    return {'ok': not problems, 'problems': problems}


def demote(project: dict[str, Any], rule_id: str, scope: list[str], title: str | None) -> dict[str, Any]:
    """Turns a rule into an active, scoped decision, which frees a line of the block."""
    rules = current_rules(project)
    rule = next((rule for rule in rules if rule['id'] == rule_id), None)
    if rule is None:
        raise ValueError(f'{rule_id} is not a current rule')
    decisions = current_decisions(project)
    new_id = next_id('D', [d['id'] for d in decisions], 4)
    decision = {'id': new_id, 'title': (title or decision_title(rule['text'])).strip(), 'status': 'active',
                'date': today(), 'scope': scope, 'tags': [],
                'source': f"file://{project['rules_file']}#{rule_id}", 'supersedes': None, 'superseded_by': None,
                'body': f"{rule['text']}\n\nWas project rule {rule_id} until {today()}."}
    decision['file'] = decision_file_name(decision)
    decisions_dir = project['decisions_dir']
    changes: dict[Path, str] = {decisions_dir / decision['file']: render_decision(decision),
                                decisions_dir / INDEX_FILE: render_index(decisions + [decision])}
    history = read_text(decisions_dir / HISTORY_FILE)
    changes[decisions_dir / HISTORY_FILE] = history_with(history, f"{rule_id} → demoted to {new_id} on {today()}: {rule['text']}")
    with_rule_block(project, changes, [entry for entry in rules if entry['id'] != rule_id])
    commit = apply_changes(project, changes, f'docs(rules): demote {rule_id} to {new_id}')
    return {'id': new_id, 'paths': sorted(relative(project, path) for path in changes), 'commit': commit}


def public(decision: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in decision.items() if key != 'file'}


def status(project: dict[str, Any]) -> dict[str, Any]:
    return {
        'repo': str(project['repo']), 'rulesFile': project['rules_file_name'],
        'decisionsDir': project['decisions_dir_name'], 'rules': len(current_rules(project)),
        'decisions': len(current_decisions(project, include_inactive=False)),
        'pending': len(pending(load_queue(project['queue']))),
    }


def dispatch(args: argparse.Namespace) -> Any:
    if args.command == 'glob-test':
        payload = read_payload()
        return {'match': glob_match(payload['pattern'], payload['path'])}
    if args.command == 'recall':
        return recall(Path(args.fixture))
    if args.command == 'next-id-test':
        payload = read_payload()
        return {'id': next_id(payload['prefix'], payload['existing'], payload['width'])}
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
    if args.command == 'decisions':
        return [public(d) for d in current_decisions(project, include_inactive=args.all)]
    if args.command in ('propose', 'pending', 'asked', 'reject'):
        payload = read_payload() if args.command == 'propose' else None
        with locked(project):
            if args.command == 'propose':
                return propose(project, payload)
            queue = load_queue(project['queue'])
            if args.command == 'pending':
                return pending(queue)
            if args.command == 'asked':
                chosen = [find_candidate(queue, candidate_id) for candidate_id in args.ids]
                for candidate in chosen:
                    candidate['askedAt'] = now()
                save_queue(project['queue'], queue)
                return {'asked': len(chosen)}
            candidate = find_candidate(queue, args.id)
            candidate['status'] = 'rejected'
            candidate['answeredAt'] = now()
            save_queue(project['queue'], queue)
            return {'id': args.id, 'status': 'rejected'}
    if args.command == 'accept':
        with locked(project):
            return accept(project, args.id, args.as_kind, args.supersedes, args.text, args.title)
    if args.command == 'lint':
        return lint(project)
    if args.command == 'demote':
        with locked(project):
            return demote(project, args.id, args.scope, args.title)
    if args.command == 'search':
        return rank(args.text, entries(project, args.all), args.limit)
    if args.command == 'match':
        return matching_decisions(project, args.paths)
    if args.command == 'write-decision-test':
        decision = read_payload()
        directory = project['decisions_dir']
        write_atomic(directory / decision_file_name(decision), render_decision(decision))
        write_index(directory, current_decisions(project))
        return {'ok': True}
    raise ValueError(f'Unknown command {args.command}')


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--project', required=True, help='Project name in config.json')
    commands = parser.add_subparsers(dest='command', required=True, metavar='COMMAND')
    commands.add_parser('status', help='Configured paths and counts')
    commands.add_parser('rules', help='The rules in the managed block')
    commands.add_parser('propose', help='Queue a rule or decision candidate (JSON on stdin)')
    commands.add_parser('pending', help='Candidates waiting for the user, oldest first')
    commands.add_parser('asked', help='Mark candidates as asked').add_argument('ids', nargs='+')
    commands.add_parser('reject', help='The user said no').add_argument('id')
    accepted = commands.add_parser('accept', help='The user said yes: write the entry and commit it')
    accepted.add_argument('id')
    accepted.add_argument('--as', dest='as_kind', choices=sorted(KINDS))
    accepted.add_argument('--supersedes', help='R-... or D-... this entry replaces')
    accepted.add_argument('--text', help='Wording to save instead of the candidate text')
    accepted.add_argument('--title', help="A decision's title (default: its first sentence)")
    demoted = commands.add_parser('demote', help='Turn a rule into a scoped decision')
    demoted.add_argument('id')
    demoted.add_argument('--scope', nargs='+', required=True)
    demoted.add_argument('--title')
    commands.add_parser('lint', help='Report hand edits that broke the block or the decisions')
    search = commands.add_parser('search', help='Rules, decisions and candidates ranked for TEXT')
    search.add_argument('text')
    search.add_argument('--all', action='store_true', help='Include superseded decisions')
    search.add_argument('--limit', type=int, default=5)
    commands.add_parser('match', help='Active decisions whose scope matches any of the paths').add_argument(
        '--paths', nargs='+', required=True)
    commands.add_parser('recall', help='Top-3 recall of search on a fixture file').add_argument('fixture')
    commands.add_parser('decisions', help='Active decisions (--all: superseded too)').add_argument('--all', action='store_true')
    # Debug and test commands, hidden from --help.
    commands.add_parser('normalize').add_argument('text')
    commands.add_parser('render-test')
    commands.add_parser('write-decision-test')
    commands.add_parser('next-id-test')
    commands.add_parser('glob-test')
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
