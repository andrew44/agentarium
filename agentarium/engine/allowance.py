"""A monthly allowance, spread over the working days left in the billing period.

With AGENTARIUM_BUDGET_MONTHLY set, the daily limit is worked out each day as

    (allowance - spent so far this period, before today) / working days left (today included)

so a month that starts with a fortnight off leaves more per day for the rest of it, and a heavy
week leaves less. It is a limit, not a target. Spend before today is used, so today's limit holds
still while you work. Today always counts as one working day, even on a weekend or a day off: you
are working now. The allowance resets on AGENTARIUM_BUDGET_RESET_DAY (1 by default; a reset day
past the end of a short month falls on its last day).

  AGENTARIUM_BUDGET_MONTHLY     e.g. 500                 the allowance per billing period
  AGENTARIUM_BUDGET_RESET_DAY   1..31 (default 1)        day of the month the allowance resets
  AGENTARIUM_BUDGET_WORKDAYS    mon-fri (default)        e.g. "mon-sat", "sun-thu", "mon,wed,fri", "all"
  AGENTARIUM_BUDGET_DAYS_OFF    e.g. "2026-12-24..2026-12-31,2027-01-04"   holidays, dates or ranges

Pure date arithmetic, no imports from agentarium: scripts/statusline.py keeps its own copy of
`period_of` and `working_days_left` (it is installed as a single file) and a test holds the two together.
"""
from __future__ import annotations

import calendar as _cal
import os
import re
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from typing import Dict, List, Mapping, Optional, Set, Tuple, Union

DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')


@dataclass
class Calendar:
    reset_day: int = 1                                      # 1..31
    workdays: Set[int] = field(default_factory=lambda: {1, 2, 3, 4, 5})   # 0 = Sunday .. 6 = Saturday
    days_off: List[Tuple[str, str]] = field(default_factory=list)          # inclusive YYYY-MM-DD ranges


def ymd(d: Union[date, datetime]) -> str:
    return d.strftime('%Y-%m-%d')


def js_day(d: date) -> int:
    """0 = Sunday .. 6 = Saturday."""
    return (d.weekday() + 1) % 7


def parse_workdays(raw: Optional[str]) -> Set[int]:
    """"mon-fri" | "mon,wed,fri" | "sun-thu" | "all" -> weekday numbers. Falls back to Monday to Friday."""
    s = (raw or '').strip().lower()
    if not s:
        return {1, 2, 3, 4, 5}
    if s in ('all', 'every', 'daily'):
        return {0, 1, 2, 3, 4, 5, 6}
    out: Set[int] = set()
    for part in [p.strip() for p in s.split(',') if p.strip()]:
        ends = [DAYS.index(x.strip()[:3]) if x.strip()[:3] in DAYS else -1 for x in part.split('-')]
        a = ends[0]
        b = ends[1] if len(ends) > 1 else None
        if a < 0 or (b is not None and b < 0):
            continue
        if b is None:
            out.add(a)
        else:
            d = a
            while True:
                out.add(d)
                if d == b:
                    break
                d = (d + 1) % 7
    return out or {1, 2, 3, 4, 5}


def parse_days_off(raw: Optional[str]) -> List[Tuple[str, str]]:
    """"2026-12-24..2026-12-31, 2027-01-04" -> inclusive ranges. Malformed entries are skipped."""
    out = []
    for part in [p.strip() for p in (raw or '').split(',') if p.strip()]:
        ends = [x.strip() for x in part.split('..')]
        a, b = ends[0], (ends[1] if len(ends) > 1 else ends[0])
        if DATE_RE.match(a) and DATE_RE.match(b):
            out.append((a, b) if a <= b else (b, a))
    return out


def calendar(env: Optional[Mapping[str, str]] = None) -> Calendar:
    env = os.environ if env is None else env
    try:
        r = int(float((env.get('AGENTARIUM_BUDGET_RESET_DAY') or '').strip() or 1))
    except ValueError:
        r = 1
    return Calendar(reset_day=min(31, max(1, r)), workdays=parse_workdays(env.get('AGENTARIUM_BUDGET_WORKDAYS')),
                    days_off=parse_days_off(env.get('AGENTARIUM_BUDGET_DAYS_OFF')))


def _reset_in(year: int, month0: int, reset_day: int) -> date:
    """The reset date in a month (month0 counts from 0 and may run past either end of the year)."""
    year += month0 // 12
    month0 %= 12
    last = _cal.monthrange(year, month0 + 1)[1]
    return date(year, month0 + 1, min(reset_day, last))


def period_of(d: Union[date, datetime], reset_day: int) -> Dict[str, str]:
    """The billing period `d` falls in: {start, end} as YYYY-MM-DD, end being the next reset."""
    day = date(d.year, d.month, d.day)
    start = _reset_in(day.year, day.month - 1, reset_day)
    if day < start:
        start = _reset_in(day.year, day.month - 2, reset_day)
    end = _reset_in(start.year, start.month, reset_day)
    return {'start': ymd(start), 'end': ymd(end)}


def working_days_left(d: Union[date, datetime], cal: Calendar) -> int:
    """Working days from `d` to the end of its period: today (always) plus each later workday not off."""
    end = period_of(d, cal.reset_day)['end']
    n = 1
    x = date(d.year, d.month, d.day) + timedelta(days=1)
    while ymd(x) < end:
        s = ymd(x)
        if js_day(x) in cal.workdays and not any(a <= s <= b for a, b in cal.days_off):
            n += 1
        x += timedelta(days=1)
    return n


def daily_share(allowance: float, spent_before_today: float, days_left: int) -> float:
    """Today's share of what's left of the allowance; never below zero."""
    return max(0.0, allowance - spent_before_today) / max(1, days_left)
