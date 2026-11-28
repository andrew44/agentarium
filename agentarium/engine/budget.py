"""Spending limits: a daily and a per-session budget. Platform-independent.

The daily limit can also come from a monthly allowance (AGENTARIUM_BUDGET_MONTHLY, see
engine/allowance.py): what is left of it, spread over the working days left before it resets. With
both set, the lower of the two applies that day.

Limits are amounts in the display currency (GBP by default; USD or EUR via AGENTARIUM_CURRENCY, see
engine/currency.py). Spend is stored in USD and converted at the configured rate.

Spend comes from the usage store (cost_usd per session, cost_events per day), which till updates at
every turn end, so the figure is at most one turn behind. Only token-billed platforms have a cost;
Copilot (premium requests) never counts towards a budget.

At `warn` percent of a limit the user gets one notice per session per day. At 100% the next prompt
is paused once (mode "block") with three ways on: send the same prompt again, prefix it with
"over-budget:", or raise the limit. After an override the session is not paused again for that
limit that day.
"""
from __future__ import annotations

import json
import math
import os
import re
from dataclasses import dataclass, field, replace
from datetime import datetime
from typing import Dict, List, Optional

from ..profile import in_budget_phase, phase_file
from ..util import js_round, now, sha1, to_fixed, today
from . import allowance, currency, store
from .db import Db

BYPASS_RE = re.compile(r'^\s*over-budget:\s*', re.I)


@dataclass
class Limits:
    daily: Optional[float] = None        # in the display currency
    session: Optional[float] = None
    monthly: Optional[float] = None      # allowance per billing period, spread over the working days left
    calendar: allowance.Calendar = field(default_factory=lambda: allowance.calendar({}))
    warn_pct: float = 80
    mode: str = 'block'                  # block | warn | off


def limits(**kw) -> Limits:
    return Limits(**kw)


def active(lim: Limits) -> bool:
    return lim.mode != 'off' and bool(lim.daily or lim.session or lim.monthly)


def daily_cap(db: Db, lim: Limits, rate: float, symbol: str, d: Optional[datetime] = None) -> Optional[Dict]:
    """Today's daily limit (display currency): the fixed one, or the allowance's share of the working
    days left, whichever is lower. -> {cap, note, left, days}; `note` says where an allowance-made limit
    came from."""
    d = d or datetime.now()
    if not lim.monthly:
        return {'cap': lim.daily, 'note': None, 'left': None, 'days': None} if lim.daily else None
    period = allowance.period_of(d, lim.calendar.reset_day)
    before = store.range_cost_usd(db, period['start'], today(d)) * rate
    days = allowance.working_days_left(d, lim.calendar)
    share = allowance.daily_share(lim.monthly, before, days)
    left = max(0.0, lim.monthly - before)
    if lim.daily and lim.daily <= share:
        return {'cap': lim.daily, 'note': None, 'left': left, 'days': days}

    def m(v: float) -> str:
        return currency.format_money(v, symbol)
    return {'cap': share, 'left': left, 'days': days,
            'note': f'{m(left)} of the {m(lim.monthly)} monthly allowance left over {days} working day{"" if days == 1 else "s"} to {period["end"]}'}


def _num(name: str) -> Optional[float]:
    raw = re.sub(r'^[£€$]+', '', (os.environ.get(name) or '').strip()).replace(',', '')
    try:
        v = float(raw) if raw else float('nan')
    except ValueError:
        return None
    return v if math.isfinite(v) and v > 0 else None


def load_limits() -> Limits:
    mode = (os.environ.get('AGENTARIUM_BUDGET_MODE') or 'block').strip().lower()
    return Limits(daily=_num('AGENTARIUM_BUDGET_DAILY'), session=_num('AGENTARIUM_BUDGET_SESSION'),
                  monthly=_num('AGENTARIUM_BUDGET_MONTHLY'), calendar=allowance.calendar(),
                  warn_pct=_num('AGENTARIUM_BUDGET_WARN') or 80, mode=mode if mode in ('block', 'warn', 'off') else 'block')


def ensure(db: Db) -> None:
    """The budget_events table, with the columns newer versions added."""
    db.exec('''CREATE TABLE IF NOT EXISTS budget_events(
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, ts TEXT, day TEXT, kind TEXT,
      action TEXT, spent REAL, limit_amount REAL, currency TEXT, digest TEXT)''')
    have = db.columns('budget_events')
    for col, typ in (('spent', 'REAL'), ('limit_amount', 'REAL'), ('currency', 'TEXT')):
        if col not in have:
            db.exec(f'ALTER TABLE budget_events ADD COLUMN {col} {typ}')   # tables from before currencies were configurable


def _log(db: Db, sid: str, kind: str, action: str, spent: float, limit: float, code: str, digest: Optional[str] = None) -> None:
    db.run('INSERT INTO budget_events(session_id,ts,day,kind,action,spent,limit_amount,currency,digest) VALUES(?,?,?,?,?,?,?,?,?)',
           sid, now(), today(), kind, action, spent, limit, code, digest)


def _seen(db: Db, sid: str, kind: str, actions: List[str]) -> List[Dict]:
    return db.all(f'SELECT action, digest FROM budget_events WHERE session_id=? AND day=? AND kind=? '
                  f'AND action IN ({",".join("?" for _ in actions)}) ORDER BY id DESC', sid, today(), kind, *actions)


def check(db: Db, sid: str, prompt: str, lim: Limits) -> Optional[Dict[str, str]]:
    """Decide what to do with this prompt: {action: 'warned' | 'blocked', message} or None. Writes budget_events."""
    if not active(lim):
        return None
    ensure(db)
    code, symbol, rate = currency.current()

    def money(v: float) -> str:
        return currency.format_money(v, symbol)
    spent = {'session': (store.session_cost(db, sid) or 0) * rate, 'daily': store.day_cost_usd(db) * rate}
    day = daily_cap(db, lim, rate, symbol)
    caps = {'session': lim.session, 'daily': day['cap'] if day else None}
    notes = {'session': '', 'daily': f' ({day["note"]})' if day and day.get('note') else ''}
    digest = sha1(prompt.strip())
    bypass = bool(BYPASS_RE.search(prompt))
    for kind in ('daily', 'session'):
        cap = caps[kind]
        if cap is None:
            continue                     # 0 is a real limit: a monthly allowance used up
        used = spent[kind]
        what = "today's" if kind == 'daily' else "this session's"
        if used >= cap:
            history = _seen(db, sid, kind, ['blocked', 'overridden', 'bypassed', 'over'])
            if any(h['action'] in ('overridden', 'bypassed') for h in history):
                continue                 # already chose to carry on today
            if bypass:
                _log(db, sid, kind, 'bypassed', used, cap, code)
                continue
            if history and history[0]['action'] == 'blocked' and history[0]['digest'] == digest:
                _log(db, sid, kind, 'overridden', used, cap, code)
                continue
            msg = (f"agentarium budget: {what} spend is {money(used)}, over the {money(cap)} limit{notes[kind]}. "
                   "To carry on, send the same prompt again or start it with 'over-budget:'. "
                   'Cheaper ways on: /compact, a smaller model (/model), or a fresh session.')
            if lim.mode == 'warn':
                if history:
                    continue
                _log(db, sid, kind, 'over', used, cap, code)
                return {'action': 'warned', 'message': msg.replace(" To carry on, send the same prompt again or start it with 'over-budget:'.", '')}
            _log(db, sid, kind, 'blocked', used, cap, code, digest)
            return {'action': 'blocked', 'message': msg}
        if used >= cap * lim.warn_pct / 100 and not _seen(db, sid, kind, ['warned']):
            _log(db, sid, kind, 'warned', used, cap, code)
            return {'action': 'warned', 'message': f'agentarium budget: {what} spend is {money(used)}, '
                                                   f'{to_fixed(used / cap * 100)}% of the {money(cap)} limit{notes[kind]}.'}
    return None


def mark_phase(db: Db, lim: Limits, file: Optional[str] = None) -> bool:
    """With AGENTARIUM_BUDGET_PROFILE set (the opt-in), mark today in the phase file once the daily
    budget passes its warning share, so profile.py switches to that profile from the next prompt for
    the rest of the day. -> True when today is marked. Never raises."""
    if not (os.environ.get('AGENTARIUM_BUDGET_PROFILE') or '').strip():
        return False
    file = file or phase_file()
    try:
        _, symbol, rate = currency.current()
        day = daily_cap(db, lim, rate, symbol)
        if not day or day['cap'] <= 0:
            return False
        pct = store.day_cost_usd(db) * rate / day['cap'] * 100
        if pct < lim.warn_pct:
            return False
        if not in_budget_phase(file):
            os.makedirs(os.path.dirname(file), exist_ok=True)
            with open(file, 'w', encoding='utf-8') as f:
                f.write(json.dumps({'day': today(), 'pct': js_round(pct)}) + '\n')
        return True
    except Exception:
        return False


def pressure(db: Db, sid: str, lim: Limits) -> Optional[Dict]:
    """How hard the budget presses: {kind, pct} for the tighter limit's share spent, once it passes
    `warn_pct`; None below that or with no limit set. sommelier reads it to route down harder before
    the limit is reached, so the pause at 100% is the last resort, not the first line of defence."""
    if not active(lim):
        return None
    _, symbol, rate = currency.current()

    def share(used: float, cap: float) -> float:
        return used / cap * 100 if cap > 0 else 100

    shares = []
    if lim.session:
        shares.append({'kind': 'session', 'pct': share((store.session_cost(db, sid) or 0) * rate, lim.session)})
    day = daily_cap(db, lim, rate, symbol)
    if day:
        shares.append({'kind': 'daily', 'pct': share(store.day_cost_usd(db) * rate, day['cap'])})
    top = None
    for s in shares:
        if top is None or s['pct'] > top['pct']:
            top = s
    return {'kind': top['kind'], 'pct': js_round(top['pct'])} if top and top['pct'] >= lim.warn_pct else None
