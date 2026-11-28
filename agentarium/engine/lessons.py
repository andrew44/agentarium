"""Lessons: the why and the how behind each notice, so the user learns the habit instead of being told off.

Give a man a fish and you feed him for a day. A notice that only says "this prompt is expensive"
fixes one prompt; one that says why it costs what it does, and what to type next time, fixes the
habit. Each prompt-time helper (hold-up, ballast, parrot, haggle, sommelier, doggybag, budget)
appends `teach()` to its message:

  the first AGENTARIUM_FISHINGROD_TIMES times (3) a lesson comes up, the full lesson: "Why: ... Next time: ..."
  after that, or when it was already taught in this session, a one-line pointer to `agentarium fishingrod <key>`

AGENTARIUM_FISHINGROD = on (default) | always (the full lesson every time) | off (no lessons, no pointer).
What was shown is logged to `fishingrod_events` (the lesson key, never the prompt). Never raises.
"""
from __future__ import annotations

import os
from typing import Callable, Dict, List, Optional

from ..util import round_to
from . import events
from .db import with_db
from .pricing import rates_for

Lesson = Dict[str, str]   # key, topic, why, how, example?
Context = Dict[str, Optional[str]]   # from, to (model ids to price), from_name, to_name (names to show)


def _ratio(a: Optional[str], b: Optional[str]) -> Optional[float]:
    """How many times dearer per input token `a` is than `b` (None when unknown or not dearer)."""
    if not a or not b:
        return None
    try:
        x, y = rates_for(a)['input'], rates_for(b)['input']
        return round_to(x / y, 1) if x > 0 and y > 0 and x > y else None
    except Exception:
        return None


def _model_down(c: Context) -> Lesson:
    x = _ratio(c.get('from'), c.get('to'))
    small = (c.get('to_name') or 'haiku').lower()
    if x:
        dearer = f'{c.get("from_name") or c.get("from")} costs about {x:g} times as much per input token as {c.get("to_name") or c.get("to")}'
    else:
        dearer = 'the largest models cost several times as much per token as the small ones'
    return {
        'key': 'model-down', 'topic': 'A small job on a big model',
        'why': f'{dearer}. A lookup, a rename, a one-file fix or a format change comes out the same on the smaller model.',
        'how': f"match the model to the job: /model {small} (or start the prompt with '{small}:') for lookups and mechanical edits; "
               'keep the big model for design, hard bugs and work across many files.',
    }


LESSONS: List[Callable[[Context], Lesson]] = [
    lambda c: {
        'key': 'new-task', 'topic': 'Starting a new task in an old conversation',
        'why': "the model keeps no memory between requests, so every step re-sends the whole conversation. The last task's tokens "
               "are billed again at each step of the new one, though it doesn't need them, and they give it more to wade through.",
        'how': 'when a task is done, /clear before the next one (doggybag keeps a note of where you got to). If part of it still '
               'matters, /compact and say what to keep.',
        'example': '/compact keep only the decisions about the API shape',
    },
    lambda c: {
        'key': 'heavy-context', 'topic': 'A long conversation',
        'why': "each step costs roughly in proportion to the conversation's length: at 150,000 tokens a step costs about 15 times "
               'what it does at 10,000, and a model follows a long conversation less closely than a short one.',
        'how': '/compact at natural break points (a feature done, the tests passing) and name what to keep. One task per conversation '
               'keeps them short to begin with.',
        'example': '/compact keep the plan and the failing test',
    },
    lambda c: {
        'key': 'cold-cache', 'topic': 'Coming back after the cache went cold',
        'why': 'the prompt cache keeps your conversation for 5 minutes after the last request (an hour on some plans). Inside that '
               'window it is re-read at a small fraction of the input price; after it, the whole conversation is written to the cache '
               'again at 1.25 times the full input price.',
        'how': 'before a break, leave it: doggybag packs a note, and /clear when you come back starts from that note instead of '
               "the whole conversation. Or send the next prompt before the status line's cache countdown runs out.",
    },
    lambda c: {
        'key': 'repeated-rule', 'topic': 'Telling the AI the same rule every session',
        'why': 'each session starts blank. Only instruction files such as CLAUDE.md load every time, so a rule typed in a prompt '
               "lasts one session, and when it's forgotten you pay for the wrong work and then the correction.",
        'how': 'write standing rules into CLAUDE.md, one short line each, worded as a rule.',
        'example': '- Use pnpm, never npm.',
    },
    lambda c: {
        'key': 'correction', 'topic': 'Correcting the AI',
        'why': 'a correction pays twice: once for the steps that went the wrong way and again to redo them, and both re-read the '
               'whole conversation. Most corrections come from something the prompt left the AI to guess.',
        'how': 'say what "done" looks like up front: the file to change, the behaviour you expect, the test that should pass and '
               "what not to touch. If it's a rule for every session, put it in CLAUDE.md.",
        'example': 'Fix the date parsing in src/parse.ts so "2026-11-21" works; `npm test -- parse` should pass; don\'t change the exports.',
    },
    lambda c: {
        'key': 'repeated-prompt', 'topic': 'Pasting the same prompt again and again',
        'why': 'a long prompt retyped drifts a little each time, and small changes give different results. A slash command sends '
               'the same words every time and costs one line to call.',
        'how': 'save it as .claude/commands/<name>.md, with $ARGUMENTS where the part that changes goes, then type /<name>.',
    },
    lambda c: {
        'key': 'big-task', 'topic': 'A broad, open-ended task',
        'why': "an agent's cost is mostly reading: every step re-reads the conversation plus the files and tool output it pulled "
               'in. A broad prompt makes it explore, and each file it opens is paid for again at every later step.',
        'how': 'name the files, the change and how to check it. Split a big job into steps you can check one at a time.',
        'example': 'instead of "clean up the auth code": "In src/auth/session.ts, move token refresh into refreshToken(); '
                   '`npm test -- auth` should pass; don\'t touch the routes."',
    },
    _model_down,
    lambda c: {
        'key': 'model-up', 'topic': 'A hard job on a small model',
        'why': 'a small model on a hard task often needs several attempts and corrections, each re-reading the conversation. '
               'One good answer from a stronger model usually costs less than three weak ones.',
        'how': "for design, debugging across files or tricky reasoning, start the prompt with 'opus:' or switch with /model; "
               'drop back to the smaller model for the routine steps after.',
    },
    lambda c: {
        'key': 'prefix-change', 'topic': 'Editing instruction files mid-session',
        'why': 'the prompt cache keys on the start of each request: instruction files such as CLAUDE.md, settings, MCP servers '
               'and the skill listing. Change any of them and the next request that picks the change up writes the whole '
               'conversation to the cache again at 1.25 times the input price, instead of reading it at a tenth.',
        'how': 'note the change you want and make it at the end of the session, or just before a /clear, when the cache is '
               'being rebuilt anyway.',
    },
    lambda c: {
        'key': 'subagent', 'topic': 'Sending a subagent',
        'why': 'a subagent starts with an empty cache: it loads its own system prompt and tool definitions, then reads whatever '
               'files it needs again. Two subagents on the same job pay all of that twice, and one sent to look a single thing up '
               'pays it for an answer one Grep would give.',
        'how': 'use a subagent for a broad search or a separate piece of work, one per job. For a single lookup, ask for the '
               'Read or Grep directly.',
    },
    lambda c: {
        'key': 'big-paste', 'topic': 'Pasting a big log or file into the prompt',
        'why': 'a prompt stays in the conversation for the rest of the session. A pasted log is written to the cache once and '
               're-read at every later step, all of it, though the answer is usually in a few lines: 100,000 tokens re-read over '
               '30 steps is 3 million tokens.',
        'how': "name the file and what you're looking for, and let the agent search it. For terminal output, send it to a file "
               'first (`npm test > test.log 2>&1`) and point at that.',
        'example': 'The worker crashes at start-up; the log is logs/worker.log. Find the first error and what led up to it.',
    },
    lambda c: {
        'key': 'over-budget', 'topic': 'Running through the budget',
        'why': 'most spend comes from two habits: long conversations re-read at every step, and the biggest model doing small jobs.',
        'how': "`agentarium report` shows where today's money went. /clear between tasks and a smaller model for routine work "
               'stretch the same budget furthest.',
    },
]


def all_lessons(c: Optional[Context] = None) -> List[Lesson]:
    """Every lesson."""
    return [f(c or {}) for f in LESSONS]


def get(key: str, c: Optional[Context] = None) -> Optional[Lesson]:
    """One lesson by key (None if unknown)."""
    return next((lsn for lsn in all_lessons(c) if lsn['key'] == key), None)


def text(lsn: Lesson) -> str:
    """The full lesson as text, for a notice."""
    def cap(s: str) -> str:
        return s[:1].upper() + s[1:]
    example = f' For example: {lsn["example"]}' if lsn.get('example') else ''
    return f'Why: {cap(lsn["why"])}\nNext time: {cap(lsn["how"])}{example}'


def pointer(key: str) -> str:
    """The one-line pointer once the full lesson has been seen enough."""
    return f'(Why, and what to do next time: agentarium fishingrod {key})'


def mode() -> str:
    v = (os.environ.get('AGENTARIUM_FISHINGROD') or '').strip().lower()
    return v if v in ('off', 'always') else 'on'


def times() -> int:
    raw = (os.environ.get('AGENTARIUM_FISHINGROD_TIMES') or '').strip()
    try:
        v = float(raw) if raw else float('nan')
    except ValueError:
        return 3
    return int(v) if v == v and v.is_integer() and 0 <= v <= 100 else 3


def taught(db_path: str) -> Dict[str, Dict]:
    """How often each lesson was taught in full: {key: {total, sessions: set}}."""
    out: Dict[str, Dict] = {}
    try:
        def go(db):
            if 'fishingrod_events' not in db.tables():
                return
            for r in db.all("SELECT lesson, session_id FROM fishingrod_events WHERE action='taught'"):
                e = out.setdefault(str(r['lesson']), {'total': 0, 'sessions': set()})
                e['total'] += 1
                e['sessions'].add(str(r['session_id']))
        with_db(db_path, go, read_only=True)
    except Exception:
        pass   # no database yet: nothing taught
    return out


def teach(db_path: str, key: str, session_id: str, source: str, c: Optional[Context] = None) -> str:
    """What to add to a notice about `key`: '\\n' + the lesson, '\\n' + a pointer, or '' (off, unknown key). Never raises."""
    try:
        m = mode()
        lsn = get(key, c)
        if m == 'off' or not lsn:
            return ''
        seen = taught(db_path).get(key)
        full = m == 'always' or (not (seen and session_id in seen['sessions']) and (seen['total'] if seen else 0) < times())
        events.log(db_path, 'fishingrod_events', {'session_id': session_id, 'source': source, 'lesson': key,
                                                  'action': 'taught' if full else 'pointer'})
        return '\n' + (text(lsn) if full else pointer(key))
    except Exception:
        return ''
