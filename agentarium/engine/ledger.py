"""Ledger: one row per session describing what it cost and what it produced.

Written at each turn end by bang-for-buck (replacing the session's row), read by bang-for-buck's
value report, waistline (cost regression), and haggle (estimates from your own history). Rows hold
numbers and tool names only: never prompt text, file contents or commands.

A row is a dict: session_id, day, cwd, model, label, cost_usd, turns, tool_calls, peak_ctx,
avg_ctx, input_tokens (fresh input + cache writes + cache reads, summed over requests),
output_tokens, prompts, tools ({name: {calls, result_tokens, errors}}), outcomes, primary, and the
attribution columns services/value.py fills in (EXTRA_COLUMNS).
"""
from __future__ import annotations

import json
import math
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

from ..util import dumps, js_round, now, today
from .db import Db
from .outcomes import outcomes_of, primary, total
from .trace import Trace, approx_tokens, cost_usd, last_model, peak_context

Obj = Dict[str, Any]

# Columns added after the first ledger: (name, type, JSON?).
EXTRA_COLUMNS = [
    ('project', 'TEXT', False), ('developer', 'TEXT', False), ('provider', 'TEXT', False), ('category', 'TEXT', False),
    ('status', 'TEXT', False), ('status_reason', 'TEXT', False), ('last_ts', 'REAL', False), ('usage', 'TEXT', True),
    ('agents', 'TEXT', True), ('models', 'TEXT', True), ('dead_usd', 'REAL', False), ('dead', 'TEXT', True), ('commits', 'TEXT', True),
    ('scope_usd', 'REAL', False),
]


def ensure(db: Db) -> None:
    db.exec('''CREATE TABLE IF NOT EXISTS ledger(
        session_id TEXT PRIMARY KEY, ts TEXT, day TEXT, cwd TEXT, model TEXT, label TEXT, cost_usd REAL,
        turns INTEGER, tool_calls INTEGER, peak_ctx INTEGER, avg_ctx INTEGER, input_tokens INTEGER,
        output_tokens INTEGER, prompts INTEGER, tools TEXT, outcomes TEXT, primary_outcome TEXT);
      CREATE INDEX IF NOT EXISTS idx_ledger_day ON ledger(day);
      CREATE TABLE IF NOT EXISTS outcome_marks(
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, ts TEXT, kind TEXT, note TEXT);''')
    have = db.columns('ledger')
    for col, typ, _ in EXTRA_COLUMNS:
        if col not in have:
            db.exec(f'ALTER TABLE ledger ADD COLUMN {col} {typ}')


def _day_of(ts: Optional[float]) -> str:
    return today(datetime.fromtimestamp(ts)) if ts else today()


def summarise(t: Trace, session_id: str, label: Optional[str] = None) -> Obj:
    tools: Dict[str, Dict[str, int]] = {}
    for s in t.steps:
        st = tools.setdefault(s.name, {'calls': 0, 'result_tokens': 0, 'errors': 0})
        st['calls'] += 1
        st['result_tokens'] += approx_tokens(s.result_chars)
        if s.is_error:
            st['errors'] += 1
    outcomes = outcomes_of(t)
    turns = len(t.turns)
    last_ts = next((x.ts for x in reversed(t.turns) if x.ts), None)
    return {
        'session_id': session_id, 'day': _day_of(last_ts), 'cwd': t.cwd, 'model': last_model(t), 'label': label,
        'cost_usd': cost_usd(t), 'turns': turns, 'tool_calls': len(t.steps), 'peak_ctx': peak_context(t),
        'avg_ctx': js_round(sum(x.ctx for x in t.turns) / turns) if turns else 0,
        'input_tokens': sum(x.ctx for x in t.turns),
        'output_tokens': sum(x.usage.output_tokens for x in t.turns),
        'prompts': len(t.prompts), 'tools': tools, 'outcomes': outcomes, 'primary': primary(outcomes),
    }


def record(db: Db, r: Obj) -> None:
    ensure(db)
    db.run('''INSERT INTO ledger(session_id,ts,day,cwd,model,label,cost_usd,turns,tool_calls,peak_ctx,avg_ctx,input_tokens,
                output_tokens,prompts,tools,outcomes,primary_outcome) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT(session_id) DO UPDATE SET ts=excluded.ts, day=excluded.day, cwd=excluded.cwd,
                model=excluded.model, label=COALESCE(excluded.label, ledger.label), cost_usd=excluded.cost_usd,
                turns=excluded.turns, tool_calls=excluded.tool_calls, peak_ctx=excluded.peak_ctx, avg_ctx=excluded.avg_ctx,
                input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens, prompts=excluded.prompts,
                tools=excluded.tools, outcomes=excluded.outcomes, primary_outcome=excluded.primary_outcome''',
           r['session_id'], now(), r['day'], r.get('cwd'), r.get('model'), r.get('label'), r['cost_usd'], r['turns'], r['tool_calls'],
           r['peak_ctx'], r['avg_ctx'], r['input_tokens'], r['output_tokens'], r['prompts'], dumps(r['tools']), dumps(r['outcomes']), r['primary'])
    extra = [(c, j) for c, _, j in EXTRA_COLUMNS if c in r]
    if extra:
        db.run(f'UPDATE ledger SET {", ".join(f"{c}=?" for c, _ in extra)} WHERE session_id=?',
               *[(dumps(r[c]) if j else r[c]) for c, j in extra], r['session_id'])


def mark(db: Db, session_id: str, kind: str, note: Optional[str]) -> None:
    ensure(db)
    db.run('INSERT INTO outcome_marks(session_id,ts,kind,note) VALUES(?,?,?,?)', session_id, now(), kind, note)


def _parse_any(s: Any) -> Any:
    try:
        return json.loads(str(s))
    except ValueError:
        return None


def _parse_json(s: Any) -> Obj:
    try:
        v = json.loads(str(s if s is not None else '{}'))
        return v if isinstance(v, (dict, list)) else {}
    except ValueError:
        return {}


# Marks that set a session's status rather than add an outcome (deadwood mark / bang-for-buck mark).
STATUS_MARKS = {
    'accepted': 'succeeded', 'succeeded': 'succeeded', 'rejected': 'discarded', 'discarded': 'discarded',
    'abandoned': 'abandoned', 'failed': 'failed',
}


def _n(v: Any) -> float:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return 0
    return x if math.isfinite(x) else 0


def rows(db: Db, since: Optional[str], until: Optional[str] = None) -> List[Obj]:
    """Ledger rows with day in [since, until] (inclusive; None = open), hand-marked outcomes merged in."""
    if 'ledger' not in db.tables():
        return []
    marks: Dict[str, Dict[str, int]] = {}
    if 'outcome_marks' in db.tables():
        for m in db.all('SELECT session_id, kind, COUNT(*) AS n, MAX(id) AS last FROM outcome_marks GROUP BY session_id, kind ORDER BY last'):
            marks.setdefault(m['session_id'], {})[m['kind']] = int(m['n'])
    out = []
    for r in db.all('SELECT * FROM ledger WHERE day >= ? AND day <= ? ORDER BY day, ts', since or '0000-00-00', until or '9999-99-99'):
        outcomes = _parse_json(r.get('outcomes'))
        marked = None
        for k, n in marks.get(r['session_id'], {}).items():
            if k in STATUS_MARKS:
                marked = STATUS_MARKS[k]
            else:
                outcomes[k] = outcomes.get(k, 0) + n
        row = {
            'session_id': r['session_id'], 'day': r['day'], 'cwd': r['cwd'], 'model': r['model'], 'label': r['label'],
            'cost_usd': _n(r['cost_usd']), 'turns': int(_n(r['turns'])), 'tool_calls': int(_n(r['tool_calls'])),
            'peak_ctx': int(_n(r['peak_ctx'])), 'avg_ctx': int(_n(r['avg_ctx'])), 'input_tokens': int(_n(r['input_tokens'])),
            'output_tokens': int(_n(r['output_tokens'])), 'prompts': int(_n(r['prompts'])), 'tools': _parse_json(r.get('tools')),
            'outcomes': outcomes, 'primary': primary(outcomes) if total(outcomes) else 'none',
        }
        for c, _, j in EXTRA_COLUMNS:
            v = r.get(c)
            row[c] = None if v is None else (_parse_any(v) if j else v)
        if marked and marked != row['status']:
            row['status_reason'] = f'marked {marked} by hand'
            row['status'] = marked
            row['dead_usd'] = row['cost_usd'] if marked in ('failed', 'discarded', 'abandoned') else 0 if marked == 'succeeded' else row['dead_usd']
        out.append(row)
    return out


# ---- small statistics used by the reports ---------------------------------------------------

def median(xs: List[float]) -> float:
    if not xs:
        return 0
    s = sorted(xs)
    m = len(s) // 2
    return s[m] if len(s) % 2 else (s[m - 1] + s[m]) / 2


def quantile(xs: List[float], q: float) -> float:
    if not xs:
        return 0
    s = sorted(xs)
    pos = (len(s) - 1) * q
    lo = math.floor(pos)
    return s[lo] + (s[min(lo + 1, len(s) - 1)] - s[lo]) * (pos - lo)


def mean(xs: List[float]) -> float:
    return sum(xs) / len(xs) if xs else 0


def shift_day(day: str, n: int) -> str:
    """Local day `n` days before `day` (YYYY-MM-DD)."""
    y, m, d = (int(x) for x in day.split('-'))
    return (datetime(y, m, d) - timedelta(days=n)).strftime('%Y-%m-%d')
