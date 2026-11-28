"""Usage store: one SQLite schema for every platform (default ~/.agentarium/till.db).

Rows from Claude Code and Copilot sit side by side and are comparable on label, prompts and
session counts. Billing stays platform-specific: `billing_model` says what the platform charges
for, and token columns are NULL (not 0) where the platform reports none.
"""
from __future__ import annotations

from typing import Callable, Dict, List, Optional, Tuple

from ..util import dumps, now, today
from .backup import guard_upgrade
from .classifier import Classification
from .db import Db, Row
from .evidence import TokenUsage, total_tokens

LabelFn = Callable[[float, float], str]

# The sessions columns beyond its CREATE TABLE: migrate() adds any a database lacks, so an older one catches up.
SESSION_COLUMNS: List[Tuple[str, str]] = [
    ('input_tokens', 'INTEGER'), ('output_tokens', 'INTEGER'),
    ('cache_creation_tokens', 'INTEGER'), ('cache_read_tokens', 'INTEGER'),
    ('total_tokens', 'INTEGER'), ('skills', 'TEXT'),
    ('skill_opex', 'INTEGER'), ('skill_capex', 'INTEGER'), ('skill_detail', 'TEXT'),
    ('label_source', 'TEXT'), ('llm_label', 'TEXT'), ('llm_confidence', 'REAL'),
    ('llm_reason', 'TEXT'), ('llm_model', 'TEXT'), ('llm_input_hash', 'TEXT'),
    ('billing_model', 'TEXT'),        # anthropic_tokens | copilot_premium_requests | unknown
    ('usage_status', 'TEXT'),         # reported | unavailable
    ('evidence', 'TEXT'),             # transcript | hook-events
    ('cost_usd', 'REAL'),             # NULL unless the platform bills tokens and reports usage
    ('model', 'TEXT'),                # last model seen
]


def connect(db_path: str) -> Db:
    db = Db(db_path)
    guard_upgrade(db, db_path)          # a new version keeps a copy before it changes anything
    db.transaction(lambda: migrate(db))
    return db


def migrate(db: Db) -> None:
    db.exec('''
      CREATE TABLE IF NOT EXISTS sessions(
        session_id TEXT PRIMARY KEY, source TEXT, cwd TEXT, label TEXT,
        opex_score INTEGER, capex_score INTEGER, prompt_count INTEGER DEFAULT 0,
        first_seen TEXT, updated_at TEXT);
      CREATE TABLE IF NOT EXISTS prompt_events(
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, ts TEXT,
        opex_score INTEGER, capex_score INTEGER, label TEXT, excerpt TEXT);
      CREATE INDEX IF NOT EXISTS idx_pe_session ON prompt_events(session_id);
      CREATE TABLE IF NOT EXISTS tool_events(
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, ts TEXT,
        tool TEXT, kind TEXT, skill TEXT, opex_score INTEGER, capex_score INTEGER);
      CREATE INDEX IF NOT EXISTS idx_te_session ON tool_events(session_id);
      CREATE TABLE IF NOT EXISTS cost_events(
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, ts TEXT, day TEXT, usd REAL);
      CREATE INDEX IF NOT EXISTS idx_ce_day ON cost_events(day);
    ''')
    have = db.columns('sessions')
    for col, typ in SESSION_COLUMNS:
        if col not in have:
            db.exec(f'ALTER TABLE sessions ADD COLUMN {col} {typ}')


def upsert(db: Db, sid: str, source: str, cwd: Optional[str], o: float, c: float, prompts: int, replace: bool,
           label_for: LabelFn) -> None:
    """Accumulate (replace=False) or overwrite (replace=True) keyword scores. An LLM label, once
    set, is kept: later prompts never overwrite it."""
    row = db.get('SELECT opex_score, capex_score, prompt_count FROM sessions WHERE session_id=?', sid)
    if row and not replace:
        o += row['opex_score'] or 0
        c += row['capex_score'] or 0
        prompts += row['prompt_count'] or 0
    elif row and replace:
        prompts = max(prompts, row['prompt_count'] or 0)
    ts = now()
    db.run('''INSERT INTO sessions(session_id,source,cwd,label,opex_score,capex_score,prompt_count,first_seen,updated_at,label_source)
              VALUES(?,?,?,?,?,?,?,?,?,'keywords')
              ON CONFLICT(session_id) DO UPDATE SET
                label=COALESCE(sessions.llm_label, excluded.label),
                label_source=CASE WHEN sessions.llm_label IS NULL THEN 'keywords' ELSE sessions.label_source END,
                opex_score=excluded.opex_score, capex_score=excluded.capex_score,
                prompt_count=excluded.prompt_count, updated_at=excluded.updated_at''',
           sid, source, cwd, label_for(o, c), o, c, prompts, ts, ts)


def add_prompt_event(db: Db, sid: str, o: float, c: float, label: str, excerpt: Optional[str]) -> None:
    db.run('INSERT INTO prompt_events(session_id,ts,opex_score,capex_score,label,excerpt) VALUES(?,?,?,?,?,?)',
           sid, now(), o, c, label, excerpt)


def add_tool_event(db: Db, sid: str, tool: str, kind: str, skill: str, o: float, c: float) -> None:
    db.run('INSERT INTO tool_events(session_id,ts,tool,kind,skill,opex_score,capex_score) VALUES(?,?,?,?,?,?,?)',
           sid, now(), tool, kind, skill or None, o, c)


def prompt_totals(db: Db, sid: str) -> Tuple[float, float, int]:
    r = db.get('SELECT COALESCE(SUM(opex_score),0) AS o, COALESCE(SUM(capex_score),0) AS c, COUNT(*) AS n '
               'FROM prompt_events WHERE session_id=?', sid)
    return r['o'], r['c'], r['n']


def prompt_excerpts(db: Db, sid: str, limit: int = 5) -> List[str]:
    return [str(r['excerpt']) for r in db.all(
        'SELECT excerpt FROM prompt_events WHERE session_id=? AND excerpt IS NOT NULL ORDER BY id LIMIT ?', sid, limit)]


def tool_rows(db: Db, sid: str) -> List[Row]:
    return db.all('SELECT tool, kind, skill, opex_score, capex_score FROM tool_events WHERE session_id=? ORDER BY id', sid)


def write_details(db: Db, sid: str, cls: Classification, usage: Optional[TokenUsage], billing_model: str, evidence: str) -> None:
    tok = [None] * 5 if usage is None else [usage.input_tokens, usage.output_tokens, usage.cache_creation_tokens,
                                            usage.cache_read_tokens, total_tokens(usage)]
    status = 'unavailable' if usage is None else 'reported'
    db.run('''UPDATE sessions SET input_tokens=?, output_tokens=?, cache_creation_tokens=?,
              cache_read_tokens=?, total_tokens=?, skills=?, skill_opex=?, skill_capex=?,
              skill_detail=?, billing_model=?, usage_status=?, evidence=? WHERE session_id=?''',
           *tok, dumps(cls.skills), cls.skill_opex, cls.skill_capex, dumps(cls.skill_detail), billing_model, status, evidence, sid)


def set_cost(db: Db, sid: str, usd: Optional[float], model: Optional[str]) -> None:
    """Store the session's cost so far and log the increase since the last call as a dated cost
    event, so spend can be summed per day even for sessions that span several days."""
    if usd is None:
        return
    row = db.get('SELECT cost_usd FROM sessions WHERE session_id=?', sid)
    delta = usd - ((row['cost_usd'] or 0) if row else 0)
    if delta > 1e-9:
        db.run('INSERT INTO cost_events(session_id,ts,day,usd) VALUES(?,?,?,?)', sid, now(), today(), delta)
    db.run('UPDATE sessions SET cost_usd=?, model=COALESCE(?, model) WHERE session_id=?', usd, model, sid)


def day_cost_usd(db: Db, day: Optional[str] = None) -> float:
    return float(db.get('SELECT COALESCE(SUM(usd),0) AS usd FROM cost_events WHERE day=?', day or today())['usd'])


def range_cost_usd(db: Db, frm: str, to: str) -> float:
    """USD spent on days in [frm, to) (YYYY-MM-DD, local days as cost_events records them)."""
    return float(db.get('SELECT COALESCE(SUM(usd),0) AS usd FROM cost_events WHERE day>=? AND day<?', frm, to)['usd'])


def session_cost(db: Db, sid: str) -> Optional[float]:
    r = db.get('SELECT cost_usd FROM sessions WHERE session_id=?', sid)
    return None if not r or r['cost_usd'] is None else float(r['cost_usd'])


def set_billing(db: Db, sid: str, billing_model: str) -> None:
    db.run('UPDATE sessions SET billing_model=COALESCE(billing_model, ?) WHERE session_id=?', billing_model, sid)


def llm_state(db: Db, sid: str) -> Optional[Row]:
    return db.get('SELECT llm_input_hash, llm_label FROM sessions WHERE session_id=?', sid)


def write_llm(db: Db, sid: str, res: Dict, h: str) -> None:
    """res: {label, confidence, reason, model}."""
    db.run('''UPDATE sessions SET label=?, label_source='llm', llm_label=?, llm_confidence=?,
              llm_reason=?, llm_model=?, llm_input_hash=? WHERE session_id=?''',
           res['label'], res['label'], res.get('confidence'), res.get('reason'), res.get('model'), h, sid)


def refresh_label(db: Db, sid: str, label_for: LabelFn) -> None:
    row = db.get('SELECT opex_score, capex_score FROM sessions WHERE session_id=?', sid)
    if row:
        db.run('UPDATE sessions SET label=COALESCE(llm_label, ?), updated_at=? WHERE session_id=?',
               label_for(row['opex_score'] or 0, row['capex_score'] or 0), now(), sid)
