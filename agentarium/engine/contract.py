"""Task contracts: a price agreed before an agent starts a substantial task. Used by haggle.

The estimate is built bottom-up from how this task is likely to run, learnt from your own ledger
where there is history:

  turns        typical requests per task in your sessions, scaled by how complex the prompt is
  input        every request re-reads the context (cache reads), which grows as work piles up
  tools        what each turn adds to the context (tool results, file contents): cache writes
  output       what the model writes per turn

The range is the same sum with half and twice the turns. Once contracts have finished, the
estimate is calibrated by how far off earlier ones were (median actual / estimate).
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, Optional

from ..util import js_round, now, today
from . import ledger, trace
from .db import Db, Row
from .pricing import rates_for

TIER_FACTOR = {'SIMPLE': 0.35, 'MEDIUM': 1, 'COMPLEX': 2.2, 'REASONING': 3}
DEFAULT_TURNS = 10
DEFAULT_OUTPUT_PER_TURN = 600
DEFAULT_GROWTH_PER_TURN = 2_000
FRESH_CONTEXT = 20_000      # system prompt, tools and CLAUDE.md in a brand-new session


@dataclass
class History:
    turns: float = DEFAULT_TURNS
    output_per_turn: float = DEFAULT_OUTPUT_PER_TURN
    growth_per_turn: float = DEFAULT_GROWTH_PER_TURN
    calibration: float = 1
    samples: int = 0


def ensure(db: Db) -> None:
    db.exec('''CREATE TABLE IF NOT EXISTS contracts(
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, ts TEXT, day TEXT, tier TEXT,
      est_low REAL, est_mid REAL, est_high REAL, target_usd REAL, cap_usd REAL, explicit INTEGER, transcript TEXT,
      start_offset INTEGER, progress_offset INTEGER, last_msg_id TEXT, last_msg_usd REAL, spent_usd REAL DEFAULT 0,
      status TEXT, warned INTEGER DEFAULT 0, closed_ts TEXT);
    CREATE INDEX IF NOT EXISTS idx_contracts_session ON contracts(session_id, status);''')


def history(db: Db, days: int = 60) -> History:
    rows = [r for r in ledger.rows(db, ledger.shift_day(today(), days - 1)) if r['turns'] > 0]
    h = History(samples=len(rows))
    if len(rows) >= 3:
        h.turns = max(3, js_round(ledger.median([r['turns'] / max(1, r['prompts']) for r in rows])))
        turns = sum(r['turns'] for r in rows)
        h.output_per_turn = js_round(sum(r['output_tokens'] for r in rows) / turns)
        h.growth_per_turn = max(300, js_round(ledger.median([max(0, r['peak_ctx'] - FRESH_CONTEXT) / r['turns'] for r in rows])))
    ensure(db)
    done = db.all("SELECT est_mid, spent_usd FROM contracts WHERE status='closed' AND est_mid > 0 AND spent_usd > 0 ORDER BY id DESC LIMIT 30")
    if len(done) >= 3:
        h.calibration = min(3, max(0.5, ledger.median([r['spent_usd'] / r['est_mid'] for r in done])))
    return h


def _cost(turns: int, ctx0: float, model: str, h: History) -> Dict[str, float]:
    r = rates_for(model)
    g = h.growth_per_turn
    return {
        'input': (turns * ctx0 + g * turns * (turns - 1) / 2) * r['cache_read'] / 1e6,
        'tools': g * turns * r['cache_write_5m'] / 1e6,
        'output': h.output_per_turn * turns * r['output'] / 1e6,
    }


def _sum(c: Dict[str, float]) -> float:
    return c['input'] + c['tools'] + c['output']


def estimate(tier: str, context_tokens: float, model: str, h: History) -> Dict:
    """-> {tier, turns, low, mid, high, breakdown: {input, tools, output} (USD, of mid), calibration, samples}."""
    turns = max(2, js_round(h.turns * TIER_FACTOR.get(tier, 1)))
    ctx0 = context_tokens if context_tokens > 0 else FRESH_CONTEXT
    mid = _cost(turns, ctx0, model, h)
    k = h.calibration
    return {
        'tier': tier, 'turns': turns, 'calibration': k, 'samples': h.samples,
        'low': _sum(_cost(max(1, js_round(turns / 2)), ctx0, model, h)) * k,
        'mid': _sum(mid) * k,
        'high': _sum(_cost(turns * 2, ctx0, model, h)) * k,
        'breakdown': {'input': mid['input'] * k, 'tools': mid['tools'] * k, 'output': mid['output'] * k},
    }


def open_contract(db: Db, sid: str) -> Optional[Row]:
    ensure(db)
    return db.get("SELECT * FROM contracts WHERE session_id=? AND status IN ('open','capped') ORDER BY id DESC LIMIT 1", sid)


def progress(db: Db, c: Row) -> float:
    """Count spend since the contract started: reads only the transcript written since last time."""
    if not c.get('transcript'):
        return float(c.get('spent_usd') or 0)
    try:
        t = trace.parse(str(c['transcript']), start=int(c.get('progress_offset') or 0))
    except OSError:
        return float(c.get('spent_usd') or 0)
    spent = float(c.get('spent_usd') or 0)
    last_id = c.get('last_msg_id')
    last_usd = float(c.get('last_msg_usd') or 0)
    for turn in t.turns:
        if turn.id == last_id:
            spent += turn.cost_usd - last_usd       # the same message, streamed across the boundary
        else:
            spent += turn.cost_usd
        last_id = turn.id
        last_usd = turn.cost_usd
    db.run('UPDATE contracts SET spent_usd=?, progress_offset=?, last_msg_id=?, last_msg_usd=? WHERE id=?',
           spent, t.bytes, last_id, last_usd, c['id'])
    c['spent_usd'] = spent
    return spent


def start(db: Db, sid: str, e: Dict, target_usd: float, cap_usd: float, explicit: bool, transcript: Optional[str], offset: int) -> int:
    ensure(db)
    close(db, sid)
    db.run('''INSERT INTO contracts(session_id,ts,day,tier,est_low,est_mid,est_high,target_usd,cap_usd,explicit,transcript,
                start_offset,progress_offset,spent_usd,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,'open')''',
           sid, now(), today(), e['tier'], e['low'], e['mid'], e['high'], target_usd, cap_usd, 1 if explicit else 0, transcript, offset, offset)
    return int(db.get('SELECT last_insert_rowid() AS id')['id'])


def close(db: Db, sid: str, status: str = 'closed') -> Optional[Row]:
    """Settle and close the session's open contract, if any."""
    c = open_contract(db, sid)
    if not c:
        return None
    progress(db, c)
    db.run('UPDATE contracts SET status=?, closed_ts=? WHERE id=?', status, now(), c['id'])
    return {**c, 'status': status}
