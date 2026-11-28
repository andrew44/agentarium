"""Small append-only event tables for the guard hooks (diet, sherlock, groundhog, ...). Never raises."""
from __future__ import annotations

from typing import Any, Dict

from ..util import err_text, log_err, now
from .db import with_db

TABLES: Dict[str, str] = {
    'diet_events': 'session_id TEXT, source TEXT, tool TEXT, rule TEXT, est_tokens INTEGER, action TEXT',
    'sherlock_events': 'session_id TEXT, wasted_usd REAL, session_usd REAL, findings INTEGER, top_kind TEXT',
    'groundhog_events': 'session_id TEXT, source TEXT, tool TEXT, rule TEXT, loop_key TEXT, action TEXT, detail TEXT',
    'blinkers_events': 'session_id TEXT, source TEXT, tool TEXT, rule TEXT, path TEXT, action TEXT',
    'ballast_events': 'session_id TEXT, source TEXT, rule TEXT, ctx_tokens INTEGER, step_usd REAL, band INTEGER, action TEXT',
    'parrot_events': 'session_id TEXT, source TEXT, project TEXT, key TEXT, kind TEXT, action TEXT',
    'fishingrod_events': 'session_id TEXT, source TEXT, lesson TEXT, action TEXT',
    'cachebuster_events': 'session_id TEXT, source TEXT, tool TEXT, kind TEXT, path TEXT, ctx_tokens INTEGER, usd REAL, action TEXT',
    'toomanycooks_events': 'session_id TEXT, source TEXT, rule TEXT, agent TEXT, est_usd REAL, action TEXT',
    'toomanycooks_agents': 'session_id TEXT, agent TEXT, model TEXT, requests INTEGER, tokens INTEGER, usd REAL',
    'kettle_events': 'session_id TEXT, source TEXT, ctx_tokens INTEGER, at_risk_usd REAL, seconds_left INTEGER, action TEXT',
    'diet_sizes': 'session_id TEXT, source TEXT, tool TEXT, kind TEXT, chars INTEGER, est_tokens INTEGER',
    'premium_events': 'session_id TEXT, source TEXT, used REAL, allowance REAL, prompt_sha TEXT, action TEXT',
    'colander_events': 'session_id TEXT, source TEXT, tool TEXT, program TEXT, raw_tokens INTEGER, kept_tokens INTEGER, saved_usd REAL, action TEXT',
    'holdup_events': 'session_id TEXT, source TEXT, kind TEXT, est_tokens INTEGER, lines INTEGER, usd REAL, prompt_sha TEXT, action TEXT',
}


def ensure(db, table: str) -> None:
    db.exec(f'CREATE TABLE IF NOT EXISTS {table}(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, {TABLES[table]})')


def log(db_path: str, table: str, fields: Dict[str, Any]) -> None:
    try:
        def go(db):
            ensure(db, table)
            cols = ['ts', *fields.keys()]
            db.run(f'INSERT INTO {table}({",".join(cols)}) VALUES({",".join("?" for _ in cols)})', now(), *fields.values())
        with_db(db_path, go)
    except Exception as e:
        log_err(db_path, f'event log failed ({table}: {err_text(e).splitlines()[-1] if err_text(e) else e})')
