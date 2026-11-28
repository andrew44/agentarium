"""Loops: is the agent going round in circles? Used by groundhog, before each tool call.

  failing_command   the same command has failed N times in a row (default 3), or is being re-run
                    after failing twice with nothing changed in between
  identical_call    the same call with the same input, again, with nothing changed since (default:
                    the 3rd time)
  edit_flipflop     the same edit is being made (or undone) on a file for the 3rd time
  no_progress       the last 20 calls: mostly errors, no check passing, and the context still
                    growing: tokens are going up and nothing is getting done

Only completed calls (with a result) count, so the call about to run is never counted against itself.
"""
from __future__ import annotations

import re
from typing import Any, Dict, Optional

from ..util import fmt, sha1
from .outcomes import classify_command, normalise_command, passed
from .trace import EDIT_TOOLS, Step, Trace, call_key, command, file_path

Obj = Dict[str, Any]
DEFAULTS = {'repeat': 3, 'fails': 3, 'window': 20}

# Tools that are meant to be called again and again (polling, task lists).
POLL_TOOLS = re.compile(r'^(TodoWrite|TodoRead|BashOutput|TaskOutput|TaskGet|TaskList|TaskUpdate|Monitor|ReadNotifications|'
                        r'AskUserQuestion|KillShell|ScheduleWakeup)$')
POLL_CMD = re.compile(r'\b(sleep|watch|wait|ps|top|tail\s+-f|kubectl\s+(get|rollout\s+status)|docker\s+ps|gh\s+run\s+(view|watch)|curl)\b')


def _path_of(inp: Obj) -> str:
    for k in ('file_path', 'path', 'notebook_path'):
        if inp.get(k) is not None:
            return str(inp[k])
    return ''


def _first_line(s: str) -> str:
    return next((ln.strip() for ln in s.split('\n') if ln.strip() and not re.match(r'exit code', ln.strip(), re.I)), '')[:140]


def _changes_state(s: Step) -> bool:
    return (s.name in EDIT_TOOLS and s.is_error is not True) or bool(command(s))


def detect(t: Trace, name: str, inp: Obj, o: Optional[Dict[str, int]] = None) -> Optional[Dict]:
    """The loop the pending call `name(inp)` would continue: {rule, key, count, reason, usd}, or None."""
    o = {**DEFAULTS, **(o or {})}
    done = [s for s in t.steps if s.is_error is not None]

    def cost(frm: int) -> float:
        return sum(x.cost_usd for x in t.turns[frm:])

    cmd = str(inp.get('command') if inp.get('command') is not None else '') if name == 'Bash' else ''

    # 1. the same command failing again and again
    if cmd and not POLL_CMD.search(cmd):
        norm = normalise_command(cmd)
        same = [s for s in done if command(s) and normalise_command(command(s)) == norm]
        streak = 0
        for s in reversed(same):
            if s.is_error or (classify_command(command(s)) == 'test' and not passed(s)):
                streak += 1
            else:
                break
        if streak:
            last = same[-1]
            at = done.index(last)
            unchanged = not any(s.name in EDIT_TOOLS and s.is_error is not True for s in done[at + 1:])
            if streak >= o['fails'] or (streak >= 2 and unchanged):
                first = same[len(same) - streak]
                return {'rule': 'failing_command', 'key': 'fail:' + sha1(norm)[:12], 'count': streak, 'usd': cost(first.turn),
                        'reason': f'groundhog: `{norm[:80]}` has failed {streak} times in a row'
                                  f'{", and nothing has changed since the last failure" if unchanged else ""} '
                                  f'(last error: "{_first_line(last.result_text)}"). '
                                  'Running it again will not change the answer. Stop and change strategy: re-read the error, say what you have '
                                  'tried and why it did not work, form a different hypothesis, or ask the user for help.'}

    # 2. the same call, again, with nothing changed since
    if not POLL_TOOLS.search(name) and name not in EDIT_TOOLS and not (cmd and POLL_CMD.search(cmd)):
        key = call_key(name, inp)
        n = 0
        first_turn = len(t.turns)
        for s in reversed(done):
            if s.key == key:
                n += 1
                first_turn = s.turn
            elif _changes_state(s):
                break
        if n + 1 >= o['repeat']:
            what = f'`{cmd[:80]}`' if cmd else f'{name}{f" on {_path_of(inp)}" if _path_of(inp) else ""}'
            return {'rule': 'identical_call', 'key': 'same:' + key, 'count': n + 1, 'usd': cost(first_turn),
                    'reason': f'groundhog: this is call number {n + 1} to {what} with exactly the same input, and nothing has changed '
                              'since the last one, so the result will be the same. Use the earlier result, or do something different.'}

    # 3. editing a file back and forth
    if name == 'Edit' and 'old_string' in inp:
        path = _path_of(inp)
        a = str(inp['old_string'])
        b = str(inp.get('new_string') if inp.get('new_string') is not None else '')
        flips = [s for s in done if s.name == 'Edit' and s.is_error is False and file_path(s) == path and
                 ((s.input.get('old_string') == a and s.input.get('new_string') == b) or
                  (s.input.get('old_string') == b and s.input.get('new_string') == a))]
        if len(flips) >= 2:
            return {'rule': 'edit_flipflop', 'key': 'flip:' + sha1(f'{path}\u0000' + '\u0000'.join(sorted([a, b])))[:12],
                    'count': len(flips) + 1, 'usd': cost(flips[0].turn),
                    'reason': f'groundhog: this edit to {path} has already been made or undone {len(flips)} times. Going back and forth '
                              'is not converging. Step back: write down what each version fixes and breaks, then pick one, or ask the user.'}

    # 4. tokens climbing, nothing getting done
    recent = done[-o['window']:]
    if len(recent) >= o['window']:
        errors = sum(1 for s in recent if s.is_error)
        progress = any(classify_command(command(s)) in ('test', 'lint', 'build', 'commit') and passed(s) for s in recent)
        t0 = t.turns[recent[0].turn] if recent[0].turn < len(t.turns) else None
        t1 = t.turns[recent[-1].turn] if recent[-1].turn < len(t.turns) else None
        if not progress and errors >= len(recent) * 0.6 and t0 and t1 and t1.ctx > t0.ctx * 1.25:
            return {'rule': 'no_progress', 'key': f'stall:{len(done) // o["window"]}', 'count': errors, 'usd': cost(recent[0].turn),
                    'reason': f'groundhog: {errors} of the last {len(recent)} tool calls failed, no check has passed, and the context has '
                              f'grown from {fmt(t0.ctx)} to {fmt(t1.ctx)} tokens. This is burning money '
                              'without progress. Stop, summarise what you have learned, and propose a fresh approach before going on.'}
    return None
