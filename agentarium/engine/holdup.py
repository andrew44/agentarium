"""Hold-up: a prompt that pastes in what the agent could read for itself.

A prompt stays in the conversation for the rest of the session. A 100,000-token log pasted in is
written to the cache once and then re-read at every later step, though the answer usually sits in a
few lines the agent could have found with grep. The rules here size the prompt and say what most of
it is, so the hook (scripts/holdup.py) can suggest what to do instead:

  log    timestamps, log levels or stack frames: save it to a file and say what you're after
  data   JSON, CSV or TSV: save it to a file; the agent reads a sample or queries it
  blob   base64 or hex, noise to the model: save it as a file, or attach the image itself
  diff   a unified diff: commit or stash it and name the branch; the agent runs git diff on what matters
  code   source code: give the path and the function or lines that matter
  doc    prose or Markdown (a spec, a report, an email thread): save it to a file and say which
         part or what question; the agent searches it instead of carrying all of it
  paste  anything else that big: give the path and say which part

A kind wins when its lines (or runs, for a blob) make up at least 40% of the prompt's characters,
so a short question around a big paste is still judged by the paste.

The other way a prompt runs up a bill is scope. "Refactor the whole codebase" or "fix all the bugs",
with no file, function or error named, sends the agent exploring, and every file it opens is re-read
at every later step. `too_broad()` catches the blatant ones: a short prompt that sweeps the whole
repo (or every bug in it), names nothing to start from, sets no limit and no check that says it's
done. Line shapes and phrases only, no model call, nothing stored.
"""
from __future__ import annotations

import re
from typing import Callable, Dict, List, Optional, Set

from ..util import fmt, js_round, round_to
from .pricing import rates_for
from .promptscore import rate
from .trace import approx_tokens

KIND_SHARE = 0.4          # the share of the prompt's characters a kind needs to name it
BLOB_RUN = 200

# 2026-11-25T10:00:00, [10:00:00], Nov 25 10:00:00 (syslog), Nov 25, 2026 10:00:00 (java.util.logging), I1125 10:00:00 (glog), epoch seconds
TIMESTAMP = re.compile(r'^\W{0,3}(\d{4}[-/.]\d{2}[-/.]\d{2}[T ]?\d{2}:\d{2}|\d{2}:\d{2}:\d{2}|'
                       r'[A-Z][a-z]{2} +\d{1,2},? (\d{4} )?\d{1,2}:\d{2}:\d{2}|[IWEF]\d{4} \d{2}:\d{2}:\d{2}|\d{10}(\.\d+)?\s)')
# a level that starts the line ([ERROR] ..., INFO:root:...), or logfmt and JSON log fields; code that
# merely mentions ERROR somewhere doesn't count
LEVEL = re.compile(r'^\W{0,3}(TRACE|DEBUG|INFO|NOTICE|WARN(ING)?|ERROR|FATAL|CRIT(ICAL)?|SEVERE|PANIC)\b|\b(level|lvl|severity)=\w|'
                   r'"(level|severity|lvl)"\s*:')
FRAME = re.compile(r'^(\s+at\s+\S|\s*File ".+", line \d+|Traceback \(most recent call last\)|\s*#\d+\s+0x[0-9a-f]+|goroutine \d+ \[|'
                   r'Caused by: |\s*\.\.\. \d+ more$)')
JSON_LINE = re.compile(r'^\s*([{}\[\]]+,?|"(?:[^"\\]|\\.)*"\s*:.*|"(?:[^"\\]|\\.)*",?|-?\d[\d.eE+-]*,?|true,?|false,?|null,?)\s*$')
BLOB = re.compile(rf'[A-Za-z0-9+/=_-]{{{BLOB_RUN},}}')

# a hunk header is what makes the +, - and space lines around it a diff and not a list or code
HUNK = re.compile(r'^@@ -\d+(,\d+)? \+\d+(,\d+)? @@', re.M)
DIFF_LINE = re.compile(r'^(diff --git |index [0-9a-f]+\.\.|--- |\+\+\+ |@@ |[+\- ]|\\ No newline)')
CODE_LINE = re.compile(r'[{};]\s*$|=>|^\s*[)\]}]|^\s*(//|/\*|#!|#include\b)|^\s+\*(\s|/|$)|'
                       r'^\s*(import|export|from|const|let|var|function|def|class|return|if|elif|else|for|while|switch|case|try|catch|except|'
                       r'public|private|protected|static|async|await|package|func|fn|use|struct|interface|type|module|require|@\w+)\b.*[(=:{<]')
# six words or more, almost all letters: a sentence. Markdown markers (#, -, 1., >, |) in front are allowed
PROSE_LINE = re.compile(r'^\s*(#{1,6}|[-*+]|\d+[.)]|>|\|)?\s*[A-Za-z"\'(*_`\[].*$')


def _is_log(line: str) -> bool:
    return bool(TIMESTAMP.search(line) or FRAME.search(line) or LEVEL.search(line))


def _is_json(line: str) -> bool:
    return bool(JSON_LINE.match(line)) or (len(line) > BLOB_RUN and bool(re.match(r'\s*[{\[]', line)) and '":' in line)


def _table_lines(lines: List[str]) -> Set[int]:
    """Lines of a delimited table: the commas (or tabs) per line most lines share, when that is 2 or
    more, on lines with no more than two spaces a field. Prose has commas too, but long runs of
    words between them, and rarely the same number on line after line."""
    counts = []
    for ln in lines:
        tabs = ln.count('\t')
        cells = tabs if tabs >= 2 else ln.count(',')
        counts.append(cells if ln.count(' ') <= 2 * (cells + 1) else 0)
    freq: Dict[int, int] = {}
    for c in counts:
        if c >= 2:
            freq[c] = freq.get(c, 0) + 1
    mode = 0
    for c, n in freq.items():
        if n > freq.get(mode, 0):
            mode = c
    return {i for i, c in enumerate(counts) if c == mode} if mode else set()


def _is_prose(line: str) -> bool:
    if not PROSE_LINE.match(line):
        return False
    words = [w for w in line.strip().split() if re.search(r'[A-Za-z]{2,}', w)]
    letters = len(re.findall(r"[A-Za-z\s,.'’;:!?()\"-]", line))
    return len(words) >= 6 and letters / len(line) >= 0.85


def measure(prompt: str) -> Dict:
    """How big the prompt is and what most of it is: {kind, tokens, lines, share}."""
    chars = len(prompt)
    lines = re.split(r'\r?\n', prompt)
    table = _table_lines(lines)
    hunks = bool(HUNK.search(prompt))
    size = {'log': 0, 'data': 0, 'diff': 0, 'code': 0, 'doc': 0}
    for i, line in enumerate(lines):
        if not line.strip():
            continue
        # first match wins: a diff of code is a diff, a stack frame in a document is still a log line
        if hunks and DIFF_LINE.match(line):
            kind = 'diff'
        elif _is_log(line):
            kind = 'log'
        elif _is_json(line) or i in table:
            kind = 'data'
        elif CODE_LINE.search(line):
            kind = 'code'
        elif _is_prose(line):
            kind = 'doc'
        else:
            kind = None
        if kind:
            size[kind] += len(line)
    blob = sum(len(m.group(0)) for m in BLOB.finditer(prompt) if re.search(r'[0-9]', m.group(0)) and re.search(r'[A-Za-z]', m.group(0)))
    best = ('blob', blob)
    for item in size.items():
        if item[1] > best[1]:
            best = item
    share = best[1] / chars if chars else 0
    return {'kind': best[0] if share >= KIND_SHARE else 'paste', 'tokens': approx_tokens(chars), 'lines': len(lines),
            'share': round_to(share, 2)}


def check(prompt: str, min_tokens: float) -> Optional[Dict]:
    """The paste to speak up about, or None: under `min_tokens`, empty, or a slash command."""
    if not prompt.strip() or prompt.lstrip().startswith('/'):
        return None
    if approx_tokens(len(prompt)) < min_tokens:
        return None
    return measure(prompt)


# the whole repo, every file in it or every bug: phrases that set no edge to the work
SWEEP = [
    (re.compile(r'\b(?:whole|entire) (?:code ?base|repo(?:sitory)?|project|app(?:lication)?|code|system|solution)\b|'
                r'\b(?:code ?base|repo|project)[- ]wide\b|\b(?:across|throughout) the (?:code ?base|repo(?:sitory)?|project|app)\b', re.I),
     'the whole codebase'),
    (re.compile(r'\b(?:every|each) (?:single )?(?:file|module|component|class|page|endpoint|screen)\b|'
                r'\ball (?:the |of the )?(?:files|modules|components|classes|pages|endpoints|screens|code)\b|\beverywhere\b', re.I), 'every file'),
    (re.compile(r'\b(?:all|every) (?:the |of the )?(?:bugs?|issues|problems)\b', re.I), 'every bug'),
    (re.compile(r'\b(?:fix|refactor|improve|clean ?up|tidy|optimi[sz]e|rewrite|review|audit|moderni[sz]e) everything\b', re.I), 'everything'),
]
SWEEP_VERB = re.compile(r'\b(?:fix|review|refactor|improve|clean ?up|tidy|optimi[sz]e|rewrite|audit|document|moderni[sz]e|update|upgrade|'
                        r'go through|check|analy[sz]e|explain|understand|read|look (?:at|through|over)|convert|migrate|port|find|add|remove|'
                        r'rename|redesign|restructure|simplify)\b', re.I)
# a check that says when it's done, or a reference back to work already shown: bounded after all
BOUNDED = re.compile(r'\b(?:tests?|lint\w*|build|typecheck|tsc|ci|compiler|eslint|clippy|mypy)\b|\bthe same\b|\blike (?:you did|before|that|this)\b', re.I)
BROAD_MAX_CHARS = 400     # longer than this and the prompt probably carries the detail the rules can't see


def too_broad(prompt: str) -> Optional[Dict]:
    """A short prompt that sweeps the whole repo and names nothing to start from: {kind: 'broad',
    tokens, lines, found}, or None."""
    text = prompt.strip()
    if not text or text.startswith('/') or len(text) > BROAD_MAX_CHARS:
        return None
    found = [what for rx, what in SWEEP if rx.search(text)]
    if not found or not SWEEP_VERB.search(text) or BOUNDED.search(text):
        return None
    r = rate(text)['criteria']
    target = next(c for c in r if c['key'] == 'target')['found']
    fenced = any(not f.endswith('(-)') for f in next(c for c in r if c['key'] == 'scope')['found'])
    if target or fenced:
        return None
    return {'kind': 'broad', 'tokens': approx_tokens(len(text)), 'lines': len(re.split(r'\r?\n', text)), 'found': found}


def price(tokens: float, model: Optional[str], ttl1h: bool = False, steps: Optional[float] = None) -> Dict[str, float]:
    """What the paste costs on a token-billed model: written to the cache with the prompt, then re-read
    at every later step. `steps` is how many requests a task takes in this session (1 when unknown).
    -> {send_usd, step_usd, task_usd, steps}."""
    r = rates_for(model)
    n = max(1, js_round(steps if steps is not None else 1))
    send = tokens * (r['cache_write_1h'] if ttl1h else r['cache_write_5m']) / 1e6
    step = tokens * r['cache_read'] / 1e6
    return {'send_usd': send, 'step_usd': step, 'task_usd': send + step * (n - 1), 'steps': n}


WHAT = {
    'log': 'a pasted log',
    'data': 'pasted data (JSON, CSV or a table)',
    'blob': 'base64 or hex, which the model reads as noise',
    'diff': 'a pasted diff',
    'code': 'pasted source code',
    'doc': 'a pasted document',
    'paste': 'pasted text',
}

INSTEAD = {
    'log': "Save it to a file, or give the path of the log it came from, and say what you're after: "
           'the agent can grep it and read only the lines that matter.',
    'data': 'Save it to a file and say what you need from it: the agent can read a sample, or query it with jq or a short script.',
    'blob': "Save it as a file and give the path; if it's an image, attach the image itself.",
    'diff': 'Commit or stash it and name the branch or commit (or the files): the agent runs git diff on just the part that matters.',
    'code': "Give the path and the function or lines that matter: the agent reads just those, and the file's later changes too.",
    'doc': 'Save it to a file (or give the path it came from) and say which section or question matters: '
           'the agent searches it and reads only those parts.',
    'paste': "If it's in a file, give the path and say which part matters: the agent reads just that.",
}


def _n(v: float) -> str:
    return fmt(js_round(v))


def _lower_first(s: str) -> str:
    return s[:1].lower() + s[1:]


def message(p: Dict, paused: bool, cost: Optional[Dict] = None, money: Optional[Callable[[float], str]] = None) -> str:
    """The notice. `money` formats USD in the display currency; leave it out where the platform isn't
    billed by the token (Copilot), and the cost is told in context instead of money."""
    size = f'about {_n(p["tokens"])} tokens over {_n(p["lines"])} lines, mostly {WHAT[p["kind"]]}'
    if cost and money:
        task = f' (about {money(cost["task_usd"])} over a task like your last ones, {cost["steps"]} steps)' if cost['steps'] > 1 else ''
        carry = (f'Sent, all of it joins the conversation: about {money(cost["send_usd"])} to send, then {money(cost["step_usd"])} '
                 f'at every later step until you /clear{task}.') if paused else \
            (f"It's in the conversation now, re-read at every later step (about {money(cost['step_usd'])} a step); "
             '/compact drops it once you have what you need.')
    else:
        carry = 'Sent, all of it joins the conversation and is re-read at every later step, filling the context window.' if paused else \
            "It's in the conversation now, re-read at every later step; a new chat drops it once you have what you need."
    if paused:
        return f'hold-up: this prompt is {size}. {carry} {INSTEAD[p["kind"]]} Send the prompt again to go ahead as it is.'
    return f'hold-up: that prompt was {size}. {carry} Cheaper next time: {_lower_first(INSTEAD[p["kind"]])}'


SCOPE = {'the whole codebase': 'the whole codebase', 'every file': 'every file', 'every bug': 'every bug in it', 'everything': 'everything'}


def broad_message(b: Dict, paused: bool) -> str:
    """The notice for a prompt that sweeps the repo. No money: what the exploring costs depends on the
    repo, so it says what happens instead of guessing a price."""
    what = ' and '.join(SCOPE.get(f, f) for f in b['found'])
    why = ("names no file, function or error to start from and no check that says it's done, so the agent explores: "
           'every file it opens joins the conversation and is re-read at every later step.')
    instead = ("Name where to start and how you'll know it worked, or split it into steps you can check one at a time "
               '("in src/auth/, fix the failing login test; `npm test -- auth` should pass"). For the same change in every file, '
               'ask for a script that makes it.')
    if paused:
        return f'hold-up: this prompt asks for {what} but {why} {instead} Send the prompt again to go ahead as it is.'
    return f'hold-up: that prompt asked for {what} but {why} Cheaper next time: {_lower_first(instead)}'
