"""Trace: what an agent actually did in a session, read from a Claude Code transcript (JSONL).

Shared by the helpers that look at behaviour rather than just totals: bang-for-buck (outcomes),
sherlock (forensics), groundhog (loops), haggle (spend since a contract started) and taste-test.
Platform-specific only in the file format; everything downstream works on Steps and Turns.

Streamed assistant messages repeat their id with one content block per record, and usage is
repeated on each: tool calls are taken from every record, usage once per message id (last wins).
"""
from __future__ import annotations

import json
import math
import os
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from ..util import dumps, is_obj, parse_ts, round_to, sha1, to_int
from .evidence import TokenUsage
from .pricing import usage_cost_usd

Obj = Dict[str, Any]


@dataclass
class Step:
    id: str
    name: str
    input: Obj
    ts: Optional[float]
    turn: int                    # index into Trace.turns of the message that made the call
    result_text: str = ''
    result_chars: int = 0
    is_error: Optional[bool] = None   # None = no result seen (yet)
    sidechain: bool = False      # made inside a subagent
    key: str = ''                # name + input, hashed: identical calls share a key
    agent: str = 'main'          # 'main', or the subagent type that made the call


@dataclass
class Turn:
    id: str
    ts: Optional[float]
    model: str = ''
    usage: TokenUsage = field(default_factory=TokenUsage)
    ctx: int = 0                 # context size of this request: input + cache write + cache read
    cost_usd: float = 0.0
    text: str = ''               # the assistant's prose in this message
    sidechain: bool = False      # made inside a subagent
    agent: str = 'main'          # 'main', or the subagent type (Task/Agent subagent_type) it ran for
    latency: Optional[float] = None   # seconds from the request's input (prompt or tool result) to the first reply


@dataclass
class UserPrompt:
    text: str
    ts: Optional[float]
    turn: int


@dataclass
class Trace:
    path: str = ''
    session_id: Optional[str] = None
    cwd: Optional[str] = None
    steps: List[Step] = field(default_factory=list)
    turns: List[Turn] = field(default_factory=list)
    prompts: List[UserPrompt] = field(default_factory=list)
    bytes: int = 0               # offset just after the last complete line read (to resume from)
    api_errors: Dict[str, int] = field(default_factory=dict)   # API error messages per model
    interrupts: List[int] = field(default_factory=list)        # turn index at each "[Request interrupted by user]"


NOT_PROMPT = ('<command-', '<system-reminder', '<local-command', '<user-prompt-submit-hook', 'Caveat:', '[Request interrupted')

EDIT_TOOLS = {'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'edit', 'create', 'write'}
SEARCH_TOOLS = {'Grep', 'Glob', 'WebSearch', 'WebFetch', 'grep', 'glob', 'search', 'ToolSearch'}
AGENT_TOOLS = {'Task', 'Agent'}


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join((str(p.get('text') or '') if p.get('type') == 'text' else '') if is_obj(p) else str(p) for p in content)
    return ''


def result_text(content: Any) -> str:
    """Text of a tool_result's content (string, or a list of text/image parts)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(str(p.get('text') or '') if is_obj(p) else str(p) for p in content)
    return '' if content is None else dumps(content)


def to_usage(u: Obj) -> TokenUsage:
    cc = u.get('cache_creation') if is_obj(u.get('cache_creation')) else {}
    return TokenUsage(input_tokens=to_int(u.get('input_tokens')), output_tokens=to_int(u.get('output_tokens')),
                      cache_creation_tokens=to_int(u.get('cache_creation_input_tokens')),
                      cache_read_tokens=to_int(u.get('cache_read_input_tokens')),
                      cache_creation_1h_tokens=to_int(cc.get('ephemeral_1h_input_tokens')), fast=u.get('speed') == 'fast')


def call_key(name: str, input: Any) -> str:
    """A stable key for "the same call": tool name plus its input with keys sorted."""
    return sha1(f'{name}\u0000{json.dumps(input if input is not None else {}, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)}')[:16]


def read_text(path: str, start: int = 0, tail: Optional[int] = None) -> Tuple[str, int]:
    """Complete lines of a file from byte `start` (or only its last `tail` bytes). A line cut by the
    start is dropped, and so is an unfinished last line (still being written). Returns (text, end),
    where end is the byte offset just after the last complete line: pass it as `start` to read on."""
    with open(path, 'rb') as f:
        size = os.fstat(f.fileno()).st_size
        begin = max(0, min(start or 0, size))
        if tail is not None:
            begin = max(begin, size - tail)
        lead = 1 if begin > 0 else 0            # one byte before: was `begin` already a line start?
        f.seek(begin - lead)
        buf = f.read(size - begin + lead)
    frm = 0
    if lead:
        nl = buf.find(b'\n')
        if nl < 0:
            return '', begin
        frm = nl + 1
    last = buf.rfind(b'\n')
    if last < frm:
        return '', begin - lead + frm
    return buf[frm:last + 1].decode('utf-8', errors='replace'), begin - lead + last + 1


def parse(path: str, start: int = 0, tail: Optional[int] = None, config: Optional[Obj] = None) -> Trace:
    """Parse a transcript (or part of it: from byte `start`, or only the last `tail` bytes)."""
    text, size = read_text(path, start, tail)
    return parse_text(text, path, size, config)


def parse_text(text: str, path: str = '', size: Optional[int] = None, config: Optional[Obj] = None) -> Trace:
    trace = Trace(path=path, bytes=len(text) if size is None else size)
    turn_index: Dict[str, int] = {}
    by_tool_id: Dict[str, Step] = {}
    open_agents: List[Step] = []        # Task/Agent calls still running: sidechain turns belong to the newest
    last_input: Optional[float] = None  # when the last prompt or tool result arrived

    def agent_of(sidechain: bool) -> str:
        if not sidechain:
            return 'main'
        if open_agents:
            a = open_agents[-1]
            return str(a.input.get('subagent_type') or a.input.get('description') or 'subagent')[:60]
        return 'subagent'

    for line in text.split('\n'):
        if not line.strip():
            continue
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if not is_obj(ev):
            continue
        if not trace.session_id and ev.get('sessionId'):
            trace.session_id = str(ev['sessionId'])
        if not trace.cwd and ev.get('cwd'):
            trace.cwd = str(ev['cwd'])
        msg = ev.get('message') if is_obj(ev.get('message')) else {}
        ts = parse_ts(ev.get('timestamp'))
        sidechain = bool(ev.get('isSidechain'))
        if ev.get('type') == 'assistant' and ev.get('isApiErrorMessage'):
            last = (trace.turns[-1].model if trace.turns else '') or 'unknown'
            trace.api_errors[last] = trace.api_errors.get(last, 0) + 1
            continue
        if ev.get('type') == 'assistant':
            mid = str(msg.get('id') or ev.get('uuid') or f't{len(trace.turns)}')
            ti = turn_index.get(mid)
            if ti is None:
                ti = len(trace.turns)
                turn_index[mid] = ti
                latency = round_to(ts - last_input, 1) if ts is not None and last_input is not None and ts >= last_input else None
                trace.turns.append(Turn(id=mid, ts=ts, sidechain=sidechain, agent=agent_of(sidechain), latency=latency))
            turn = trace.turns[ti]
            if msg.get('model') and not str(msg['model']).startswith('<'):
                turn.model = str(msg['model'])
            if is_obj(msg.get('usage')):
                turn.usage = to_usage(msg['usage'])
                turn.ctx = turn.usage.input_tokens + turn.usage.cache_creation_tokens + turn.usage.cache_read_tokens
            for part in msg.get('content') if isinstance(msg.get('content'), list) else []:
                if not is_obj(part):
                    continue
                if part.get('type') == 'text' and part.get('text'):
                    turn.text += ('\n' if turn.text else '') + str(part['text'])
                if part.get('type') == 'tool_use':
                    inp = part.get('input') if is_obj(part.get('input')) else {}
                    name = str(part.get('name') if part.get('name') is not None else '')
                    step = Step(id=str(part['id']) if part.get('id') is not None else f's{len(trace.steps)}', name=name, input=inp,
                                ts=ts, turn=ti, sidechain=sidechain, key=call_key(name, inp), agent=turn.agent)
                    trace.steps.append(step)
                    by_tool_id[step.id] = step
                    if step.name in AGENT_TOOLS and not sidechain:
                        open_agents.append(step)
        elif ev.get('type') == 'user':
            content = msg.get('content')
            if isinstance(content, list):
                for part in content:
                    if not (is_obj(part) and part.get('type') == 'tool_result'):
                        continue
                    step = by_tool_id.get(str(part.get('tool_use_id')))
                    if not step:
                        continue
                    step.result_text = result_text(part.get('content'))
                    step.result_chars = len(step.result_text)
                    step.is_error = bool(part.get('is_error')) or bool(re.match(r'\s*<tool_use_error>', step.result_text))
                    if step in open_agents:
                        open_agents.remove(step)
            if ts is not None:
                last_input = ts
            if ev.get('isMeta') or sidechain:
                continue
            txt = _text_of(content).strip()
            if txt.startswith('[Request interrupted'):
                trace.interrupts.append(max(0, len(trace.turns) - 1))
            if txt and not txt.startswith(NOT_PROMPT):
                trace.prompts.append(UserPrompt(text=txt, ts=ts, turn=len(trace.turns)))
    for t in trace.turns:
        t.cost_usd = usage_cost_usd(t.usage, t.model, config)
    return trace


def cost_usd(t: Trace) -> float:
    return sum(x.cost_usd for x in t.turns)


def peak_context(t: Trace) -> int:
    return max((x.ctx for x in t.turns), default=0)


def last_model(t: Trace) -> Optional[str]:
    for x in reversed(t.turns):
        if x.model:
            return x.model
    return None


def approx_tokens(chars: int) -> int:
    """Rough token count of some text (about 4 characters a token)."""
    return math.ceil(chars / 4)


def command(s: Step) -> str:
    """The shell command of a step ('' for other tools)."""
    return str(s.input.get('command') if s.input.get('command') is not None else '') if s.name in ('Bash', 'bash', 'shell') else ''


def file_path(s: Step) -> str:
    """File path a step touches ('' when none)."""
    for k in ('file_path', 'path', 'notebook_path'):
        if s.input.get(k) is not None:
            return str(s.input[k])
    return ''
