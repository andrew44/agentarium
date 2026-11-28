"""Outcomes: what useful work a session got done, so spend can be measured per result.

Read from what the agent did (a Trace), never from what it said:

  green_suite  a test run that passed (consecutive passes of the same command count once)
  bug_fix      the same test command went from failing to passing, or a fix-type request ended
               with the change committed or the tests green
  feature      a build-type request ("add", "implement", ...) ended with code edited and then
               committed, a PR opened, or the tests green
  commit       a successful git commit
  pr           a pull request opened
  agent_task   a subagent task that came back without an error

People can also record one by hand (bangforbuck.py mark), for work no heuristic sees.
"""
from __future__ import annotations

import re
from typing import Dict, Optional

from .trace import AGENT_TOOLS, EDIT_TOOLS, Step, Trace, command

KINDS = ('feature', 'bug_fix', 'green_suite', 'commit', 'pr', 'agent_task')
Outcomes = Dict[str, int]

LABELS: Dict[str, str] = {
    'feature': 'completed feature', 'bug_fix': 'bug fixed', 'green_suite': 'passing test suite', 'commit': 'commit',
    'pr': 'pull request', 'agent_task': 'successful agent task',
}

TEST_RES = [re.compile(p, re.I) for p in (
    r'\b(npm|pnpm|yarn|bun)\s+(run\s+)?test(:\S+)?\b', r'\bnpx\s+(jest|vitest|mocha|playwright\s+test|ava)\b',
    r'(^|[\s/])(jest|vitest|mocha|pytest|rspec|phpunit|ctest|tox|nox)\b', r'\bpython3?\s+-m\s+(pytest|unittest)\b',
    r'\bgo\s+test\b', r'\bcargo\s+(test|nextest)\b', r'\b(mvnw?|gradlew?)\b.*\b(test|verify|check)\b',
    r'\bdotnet\s+test\b', r'\b(bundle\s+exec\s+)?rake\s+(test|spec)\b', r'\bnode\s+(--[\w-]+\s+)*--test\b',
    r'\bmake\s+(test|check)\b', r'\bdeno\s+test\b', r'\bswift\s+test\b', r'\bmix\s+test\b', r'\bflutter\s+test\b',
)]
LINT_RES = [re.compile(p, re.I) for p in (
    r'\b(npm|pnpm|yarn|bun)\s+(run\s+)?(lint|typecheck|type-check|check|tsc)\b',
    r'(^|[\s/])(eslint|ruff|flake8|pylint|mypy|pyright|tsc|biome|golangci-lint|shellcheck|rubocop|stylelint)\b',
    r'\bcargo\s+clippy\b', r'\bgo\s+vet\b',
)]
BUILD_RES = [re.compile(p, re.I) for p in (
    r'\b(npm|pnpm|yarn|bun)\s+(run\s+)?build\b', r'\bcargo\s+build\b', r'\bgo\s+build\b', r'\bdotnet\s+build\b',
    r'\b(mvnw?|gradlew?)\b.*\b(package|build|assemble)\b',
)]
COMMIT_RE = re.compile(r'\bgit\s+(-\S+\s+(\S+\s+)?)*commit\b(?!.*--dry-run)', re.I)
PR_RE = re.compile(r'\bgh\s+pr\s+create\b', re.I)
PUSH_RE = re.compile(r'\bgit\s+(-\S+\s+)*push\b', re.I)
FAIL_COUNT_RE = re.compile(r'\b[1-9]\d* (tests? )?(failed|failing|failures?)\b', re.I)
FAIL_LINE_RE = re.compile(r'(^|\n)\s*(FAIL|FAILED|not ok \d+)\b|# fail\s+[1-9]')
FIX_RE = re.compile(r"\b(fix|bug|broken|crash(es|ing)?|regression|error|failing|doesn'?t work|not working|issue #?\d*)\b", re.I)
BUILD_REQ_RE = re.compile(r'\b(add|implement|create|build|introduce|support|feature|new|extend|write a|make (a|it))\b', re.I)
_HEREDOC = re.compile(r'<<-?\s*([\'"]?)(\w+)\1[^\n]*\n[\s\S]*?(\n\2\b|\Z)')
_QUOTED = re.compile(r'\'[^\']*\'|"(?:[^"\\]|\\.)*"')


def bare_command(cmd: str) -> str:
    """The command itself, without heredoc bodies or quoted text (`echo "npm test"` runs no tests)."""
    return _QUOTED.sub("''", _HEREDOC.sub('', cmd))


def classify_command(raw: str) -> Optional[str]:
    """What a shell command is for (test, lint, build, commit, pr, push), or None. A chain like
    `cd x && npm test` counts as its strongest part."""
    cmd = bare_command(raw)
    if not cmd.strip():
        return None
    if PR_RE.search(cmd):
        return 'pr'
    if COMMIT_RE.search(cmd):
        return 'commit'
    if any(r.search(cmd) for r in TEST_RES):
        return 'test'
    if any(r.search(cmd) for r in LINT_RES):
        return 'lint'
    if any(r.search(cmd) for r in BUILD_RES):
        return 'build'
    if PUSH_RE.search(cmd):
        return 'push'
    return None


def passed(s: Step) -> bool:
    """True when a test/lint/build step passed: no error flag and no failure in its output."""
    if s.is_error is not False:
        return False
    return not FAIL_COUNT_RE.search(s.result_text) and not FAIL_LINE_RE.search(s.result_text)


def normalise_command(cmd: str) -> str:
    """The command with cd prefixes, env assignments and output plumbing removed: "the same test"."""
    parts = [p.strip() for p in re.split(r'&&|;|\|\|', cmd)]
    out = ' && '.join(p for p in parts if p and not re.match(r'cd\s', p))
    out = re.sub(r'\s*\|\s*(tail|head|grep|tee|less|cat)\b.*\Z', '', out, flags=re.S)
    out = re.sub(r'\s+2>&1', '', out)
    out = re.sub(r'^(\w+=\S+\s+)+', '', out)
    return re.sub(r'\s+', ' ', out).strip()


def _is_pr_tool(name: str) -> bool:
    return bool(re.search(r'create_pull_request|pull_request_create|create_pr\b', name, re.I))


def outcomes_of(t: Trace) -> Outcomes:
    out: Outcomes = {}

    def add(k: str, n: int = 1) -> None:
        if n > 0:
            out[k] = out.get(k, 0) + n

    state: Dict[str, str] = {}
    last_edit = -1
    green_after_edit = False
    shipped = False
    for i, s in enumerate(t.steps):
        if s.name in EDIT_TOOLS and s.is_error is not True:
            last_edit = i
            green_after_edit = False
        if s.name in AGENT_TOOLS and not s.sidechain and s.is_error is False:
            add('agent_task')
        if _is_pr_tool(s.name) and s.is_error is False:
            add('pr')
            shipped = True
        kind = classify_command(command(s))
        if not kind or s.is_error is None:
            continue
        if kind == 'commit' and s.is_error is False and not re.search(r'nothing to commit', s.result_text, re.I):
            add('commit')
            shipped = True
        elif kind == 'pr' and s.is_error is False:
            add('pr')
            shipped = True
        elif kind == 'test':
            key = normalise_command(command(s))
            before = state.get(key)
            if passed(s):
                if before == 'fail':
                    add('bug_fix')
                if before != 'pass':
                    add('green_suite')
                state[key] = 'pass'
                if last_edit >= 0:
                    green_after_edit = True
            else:
                state[key] = 'fail'
                green_after_edit = False
    asked = '\n'.join(p.text for p in t.prompts)
    done = last_edit >= 0 and (shipped or green_after_edit)
    if done and FIX_RE.search(asked) and not out.get('bug_fix'):
        add('bug_fix')
    if done and BUILD_REQ_RE.search(asked):
        add('feature')
    return out


def total(o: Outcomes) -> int:
    return sum(v or 0 for v in o.values())


def primary(o: Outcomes) -> str:
    """The most valuable outcome a session produced (for grouping "equivalent tasks")."""
    for k in ('feature', 'bug_fix', 'pr', 'commit', 'green_suite', 'agent_task'):
        if o.get(k):
            return k
    return 'none'
