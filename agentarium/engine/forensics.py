"""Forensics: where an agent's money went that bought nothing. Used by sherlock.

Looks at what the agent did, step by step, and finds work that added cost but no information:

  repeated_read       the same file (same range) read again with no edit to it in between
  redundant_call      the same tool call with the same input and the same result, nothing edited between
  repeated_search     a different search that came back with exactly what an earlier one did
  unused_result       a big tool result nothing later refers to (probably unused)
  overlapping_agents  two subagents sent on largely the same job
  needless_agent      a subagent for a one-step lookup a single Read or Grep would have done

Every finding carries an estimated cost. A tool result is written into the context once (a cache
write) and then re-read on every later request until the context is compacted (cache reads):
tokens x (write + reads x later turns), at the model's own rates.
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Set

from ..util import dumps, is_obj, round_to, sha1
from .pricing import rates_for
from .trace import AGENT_TOOLS, EDIT_TOOLS, SEARCH_TOOLS, Step, Trace, approx_tokens, command, file_path

Obj = Dict[str, Any]

SUBAGENT_OVERHEAD_TOKENS = 12_000   # system prompt + tool definitions a fresh subagent loads
UNUSED_MIN_CHARS = 2_000
MIN_RESULT_CHARS = 200

WHY = {
    'repeated_read': ('The file had not changed, so the second read added the same text to the context again.',
                      'Refer back to the earlier read, or read only the lines you need (offset/limit).'),
    'redundant_call': ('Same call, same input, same answer: the repeat bought no new information.',
                       'Reuse the earlier result; only re-run after something has changed.'),
    'repeated_search': ('A differently worded search returned exactly the same results as an earlier one.',
                        'Check earlier results before searching again; widen or change the search instead of rephrasing it.'),
    'unused_result': ('A large result that nothing afterwards refers to: it rode along in the context for no benefit.',
                      'Ask for less (head, grep, a narrower path or query) before pulling in big output.'),
    'overlapping_agents': ('Two subagents were briefed on largely the same job, so the work was done twice.',
                           'Give each subagent a distinct slice of the work, or send one.'),
    'needless_agent': ('A subagent loads its own system prompt and tools before doing anything; this one did a single lookup.',
                       'Do one-step lookups directly with Read, Grep or Glob.'),
}


def _later_reads(t: Trace) -> List[int]:
    """For each turn, how many later requests re-read its context before a compaction resets it."""
    n = len(t.turns)
    out = [0] * n
    run = 0
    for i in range(n - 1, -1, -1):
        out[i] = run
        prev = t.turns[i - 1].ctx if i > 0 else 0
        run = 0 if prev and t.turns[i].ctx < prev * 0.5 else run + 1    # a big drop: compacted or cleared
    return out


def _words(s: str) -> Set[str]:
    return set(re.findall(r'[a-z0-9_./-]{3,}', s.lower()))


def brief(inp: Obj) -> str:
    """What a Task/Agent call was asked to do: its description and prompt."""
    d = inp.get('description')
    p = inp.get('prompt')
    return f'{"" if d is None else d} {"" if p is None else p}'


OVERLAP = 0.5
"""Two subagent briefs that share at least half their words: largely the same job. Shared with too-many-cooks."""


def _jaccard(a: Set[str], b: Set[str]) -> float:
    if not a or not b:
        return 0
    inter = len(a & b)
    return inter / (len(a) + len(b) - inter)


def brief_overlap(a: Obj, b: Obj) -> float:
    return _jaccard(_words(brief(a)), _words(brief(b)))


def lookup_brief(prompt: str) -> bool:
    """A short brief for a one-step lookup that a single Read or Grep would have done."""
    n = len(prompt.split())
    return 0 < n <= 40 and bool(re.search(r'\b(read|find|look ?up|locate|check|what is|where is|list|show|grep|search for)\b', prompt, re.I))


_KEYWORDS = re.compile(r'^(function|return|import|export|const|string|number|undefined|private|public|static)$')


def _markers(text: str, mx: int = 80) -> List[str]:
    """Distinctive strings from a result: identifiers and paths unlikely to appear by chance."""
    seen: Dict[str, None] = {}
    for m in re.finditer(r'[A-Za-z_][A-Za-z0-9_./-]{5,}', text):
        w = re.sub(r'[./-]+$', '', m.group(0))
        if len(w) >= 6 and not _KEYWORDS.match(w):
            seen[w] = None
        if len(seen) >= 2_000:
            break
    words = list(seen)
    step = max(1, len(words) // mx)
    return [w for i, w in enumerate(words) if i % step == 0][:mx]


def subagent_overhead_usd(model: str, config: Optional[Obj] = None) -> float:
    return SUBAGENT_OVERHEAD_TOKENS * rates_for(model, config)['cache_write_5m'] / 1e6


def summary(s: Step) -> str:
    """A short, content-free description of a call: the path, pattern or command head."""
    i = s.input
    pick = file_path(s) or command(s)
    if not pick and is_obj(i):
        for k in ('pattern', 'query', 'url', 'description'):
            if i.get(k) is not None:
                pick = str(i[k])
                break
    return pick[:67] + '...' if len(pick) > 70 else pick or s.name


def investigate(t: Trace, config: Optional[Obj] = None) -> Dict:
    reads = _later_reads(t)

    def turn_model(i: int) -> str:
        if 0 <= i < len(t.turns) and t.turns[i].model:
            return t.turns[i].model
        return next((x.model for x in t.turns if x.model), '')

    def cost_of(tokens: int, turn: int) -> float:
        r = rates_for(turn_model(turn), config)
        return tokens * (r['cache_write_5m'] + r['cache_read'] * (reads[turn] if 0 <= turn < len(reads) else 0)) / 1e6

    findings: List[Dict] = []

    def add(kind: str, s: Step, detail: str, tokens: int, extra_usd: float = 0) -> None:
        usd = cost_of(tokens, s.turn) + extra_usd
        for f in findings:
            if f['kind'] == kind and f['tool'] == s.name and f['detail'] == detail:
                f['times'] += 1
                f['tokens'] += tokens
                f['usd'] += usd
                return
        why, fix = WHY[kind]
        findings.append({'kind': kind, 'tool': s.name, 'detail': detail, 'times': 1, 'tokens': tokens, 'usd': usd, 'why': why, 'fix': fix})

    steps = t.steps

    def edits_after(i: int, j: int, path: Optional[str] = None) -> bool:
        return any(s.name in EDIT_TOOLS and s.is_error is not True and (path is None or file_path(s) == path) for s in steps[i + 1:j])

    def result_hash(s: Step) -> str:
        return sha1(s.result_text)

    flagged: Set[int] = set()

    # repeated reads and redundant calls
    last_by_key: Dict[str, int] = {}
    for j, s in enumerate(steps):
        if s.is_error or s.name in EDIT_TOOLS or s.name in AGENT_TOOLS:
            continue
        i = last_by_key.get(s.key)
        last_by_key[s.key] = j
        if i is None:
            continue
        prev = steps[i]
        if s.name == 'Read':
            path = file_path(s)
            if not edits_after(i, j, path) and result_hash(prev) == result_hash(s):
                add('repeated_read', s, path, approx_tokens(s.result_chars))
                flagged.add(j)
        elif not edits_after(i, j) and s.result_chars >= 1 and result_hash(prev) == result_hash(s):
            add('redundant_call', s, command(s)[:80] if command(s) else summary(s), approx_tokens(s.result_chars))
            flagged.add(j)

    # a different search returning what an earlier search already did
    search_results: Dict[str, int] = {}
    for j, s in enumerate(steps):
        if s.name not in SEARCH_TOOLS or s.is_error or s.result_chars < MIN_RESULT_CHARS:
            continue
        h = result_hash(s)
        i = search_results.get(h)
        if i is None:
            search_results[h] = j
        elif steps[i].key != s.key and not edits_after(i, j) and j not in flagged:
            add('repeated_search', s, f'{summary(steps[i])} → {summary(s)}', approx_tokens(s.result_chars))
            flagged.add(j)

    # big results nothing later refers to: one chronological string of everything the agent wrote
    # afterwards (its prose and later tool inputs), searched from just after each call
    parts: List[str] = []
    after = [0] * len(steps)
    pos = 0
    si = 0
    for ti, turn in enumerate(t.turns):
        parts.append(turn.text)
        pos += len(turn.text) + 1
        while si < len(steps) and steps[si].turn <= ti:
            x = dumps(steps[si].input)
            parts.append(x)
            pos += len(x) + 1
            after[si] = pos
            si += 1
    while si < len(steps):
        after[si] = pos
        si += 1
    written = '\n'.join(parts)
    for j, s in enumerate(steps):
        if j in flagged or s.is_error or s.result_chars < UNUSED_MIN_CHARS or s.name in EDIT_TOOLS or s.name in AGENT_TOOLS or \
                j == len(steps) - 1:
            continue
        ms = _markers(s.result_text)
        if len(ms) >= 5 and not any(written.find(m, after[j]) >= 0 for m in ms):
            add('unused_result', s, summary(s), approx_tokens(s.result_chars))

    # subagents: overlap and needless delegation
    agents = [s for s in steps if s.name in AGENT_TOOLS and not s.sidechain]
    for a in range(len(agents)):
        for b in range(a + 1, len(agents)):
            sa, sb = agents[a], agents[b]
            if brief_overlap(sa.input, sb.input) >= OVERLAP:
                add('overlapping_agents', sb, f'"{str(sa.input.get("description") or "")[:40]}" / "{str(sb.input.get("description") or "")[:40]}"',
                    approx_tokens(min(sa.result_chars, sb.result_chars)), subagent_overhead_usd(turn_model(sb.turn), config))
    for s in agents:
        prompt = str(s.input.get('prompt') if s.input.get('prompt') is not None else '')
        if s.result_chars < 1_500 and lookup_brief(prompt):
            desc = s.input.get('description')
            add('needless_agent', s, str(desc if desc is not None else prompt)[:60], 0, subagent_overhead_usd(turn_model(s.turn), config))

    for f in findings:
        f['usd'] = round_to(f['usd'], 6)
    findings.sort(key=lambda f: -f['usd'])
    session = sum(x.cost_usd for x in t.turns)
    wasted = sum(f['usd'] for f in findings)
    by_kind: Dict[str, Dict] = {}
    for f in findings:
        k = by_kind.setdefault(f['kind'], {'count': 0, 'usd': 0, 'tokens': 0})
        k['count'] += f['times']
        k['usd'] += f['usd']
        k['tokens'] += f['tokens']
    return {'session_cost_usd': session, 'wasted_usd': min(wasted, session or wasted), 'wasted_tokens': sum(f['tokens'] for f in findings),
            'share': min(1, wasted / session) if session else 0, 'findings': findings, 'by_kind': by_kind,
            'subagents': len(agents), 'tool_calls': len(steps)}
