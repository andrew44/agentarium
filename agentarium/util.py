"""Shared utilities used by the engine and by every adapter.

The number helpers (js_round, to_fixed, fmt) round the way agentarium always has: halves away
from zero, on the exact value, so every figure reads the same as it did before the move to Python.
"""
from __future__ import annotations

from . import profile as _profile  # noqa: F401  fills unset AGENTARIUM_* settings from config.json and the profile

import hashlib
import json
import math
import os
import re
import sys
import time
import traceback
from datetime import date, datetime, timedelta, timezone
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Dict, Iterator, List, Optional, Sequence

Obj = Dict[str, Any]


# ---- numbers, rounded as before ------------------------------------------------------------

def js_round(x: float) -> int:
    """Math.round: halves go up (2.5 -> 3, -2.5 -> -2), unlike Python's round()."""
    return int(math.floor(x + 0.5))


def round_to(x: float, places: int) -> float:
    """Math.round(x * 10**places) / 10**places, the usual way to keep a few decimals."""
    k = 10 ** places
    return js_round(x * k) / k


def _quantize(x: float, decimals: int) -> Decimal:
    return Decimal(x).quantize(Decimal(1).scaleb(-decimals), rounding=ROUND_HALF_UP)


def to_fixed(x: float, decimals: int = 0) -> str:
    """Number.prototype.toFixed: '1.50', '-0.25'."""
    if not math.isfinite(x):
        return 'NaN' if math.isnan(x) else ('Infinity' if x > 0 else '-Infinity')
    q = _quantize(x, decimals)
    s = format(q, 'f')
    return s[1:] if s.startswith('-') and q == 0 else s


def fmt(n: float, decimals: int = 0, grouping: bool = True) -> str:
    """A number with thousands separators and a fixed number of decimals: fmt(1234.5, 2) -> '1,234.50'."""
    try:
        x = float(n)
    except (TypeError, ValueError):
        return 'NaN'
    if not math.isfinite(x):
        return 'NaN' if math.isnan(x) else ('∞' if x > 0 else '-∞')
    q = _quantize(x, decimals)
    s = format(q, f'{"," if grouping else ""}.{decimals}f')
    return s[1:] if s.startswith('-') and q == 0 else s


def count(n: float, one: str, many: Optional[str] = None) -> str:
    """`n` and the noun that fits it: count(1, 'pause') -> '1 pause', count(3, 'pause') -> '3 pauses'."""
    return f'{fmt(n)} {one if n == 1 else (many or one + "s")}'


def to_int(v: Any) -> int:
    """int(x or 0) for token counts that may be missing, null or strings."""
    try:
        x = float(v if v is not None else 0)
    except (TypeError, ValueError):
        return 0
    return int(x) if math.isfinite(x) else 0


def num(v: Any, fallback: float = 0.0) -> float:
    """Number(v) for a value that came out of JSON or the environment; `fallback` when it isn't one."""
    if isinstance(v, bool):
        return 1.0 if v else 0.0
    try:
        x = float(v)
    except (TypeError, ValueError):
        return fallback
    return x if math.isfinite(x) else fallback


# ---- time ------------------------------------------------------------------------------------

def now(d: Optional[datetime] = None) -> str:
    """Local time as 2026-01-31T09:15:00+0000."""
    return (d or datetime.now()).astimezone().strftime('%Y-%m-%dT%H:%M:%S%z')


def today(d: Optional[datetime] = None) -> str:
    """Local calendar day, YYYY-MM-DD (budgets reset at local midnight)."""
    return (d or datetime.now()).strftime('%Y-%m-%d')


_ISO = re.compile(r'^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?$')


def parse_iso(s: str) -> Optional[datetime]:
    """An ISO 8601 timestamp, the way Date.parse reads it: a date alone is UTC, a time without a zone
    is local time. None when it isn't one."""
    m = _ISO.match(s.strip())
    if not m:
        return None
    y, mo, d, hh, mm, ss, frac, zone = m.groups()
    try:
        dt = datetime(int(y), int(mo), int(d), int(hh or 0), int(mm or 0), int(ss or 0),
                      int((frac or '0')[:6].ljust(6, '0')))
    except ValueError:
        return None
    if zone:
        if zone in ('Z', 'z'):
            return dt.replace(tzinfo=timezone.utc)
        sign = -1 if zone[0] == '-' else 1
        digits = zone[1:].replace(':', '')
        off = timedelta(hours=int(digits[:2]), minutes=int(digits[2:4] or 0))
        return dt.replace(tzinfo=timezone(sign * off))
    if hh is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone()   # naive: local time


def parse_ts(s: Any) -> Optional[float]:
    """A timestamp (ISO string, epoch seconds or epoch milliseconds) as epoch seconds."""
    if s is None or s == '' or s == 0 or isinstance(s, bool):
        return None
    if isinstance(s, (int, float)):
        return s / 1000 if s > 1e11 else float(s)
    dt = parse_iso(str(s))
    if dt is None:
        try:
            from email.utils import parsedate_to_datetime
            dt = parsedate_to_datetime(str(s))
        except Exception:
            return None
    return dt.timestamp()


# ---- small helpers ---------------------------------------------------------------------------

def sha1(text: str) -> str:
    return hashlib.sha1(text.encode('utf-8')).hexdigest()


def log_err(db_path: str, msg: str) -> None:
    """Errors go to <db>.err, never to the screen: hooks must stay silent."""
    try:
        os.makedirs(os.path.dirname(db_path) or '.', exist_ok=True)
        with open(db_path + '.err', 'a', encoding='utf-8') as f:
            f.write(f'{now()} {msg}\n')
    except Exception:
        pass   # nowhere left to report it


def err_text(e: BaseException) -> str:
    return ''.join(traceback.format_exception(type(e), e, e.__traceback__)).rstrip() or repr(e)


def is_obj(v: Any) -> bool:
    return isinstance(v, dict)


def first(d: Any, keys: Sequence[str], fallback: Any = None) -> Any:
    """First present, non-empty value among several key spellings (camelCase / snake_case)."""
    if not isinstance(d, dict):
        return fallback
    for k in keys:
        v = d.get(k)
        if v is not None and v != '':
            return v
    return fallback


def truthy(v: Any) -> bool:
    """Python truthiness for values that came out of JSON (empty lists and objects are false)."""
    return bool(v)


def anon_session_id(cwd: Optional[str]) -> str:
    """Fallback when a platform sends no session id: stable per folder per day."""
    return 'anon-' + sha1(f'{cwd or ""}{today().replace("-", "")}')[:16]


def as_dict(value: Any) -> Obj:
    """Tool arguments arrive as an object or as a JSON string depending on the platform."""
    if isinstance(value, dict):
        return value
    if isinstance(value, str) and value.strip().startswith('{'):
        try:
            v = json.loads(value)
            return v if isinstance(v, dict) else {}
        except ValueError:
            return {}
    return {}


def walk_strings(obj: Any, depth: int = 0) -> Iterator[str]:
    if depth > 6:
        return
    if isinstance(obj, str):
        yield obj
    elif isinstance(obj, list):
        for v in obj:
            yield from walk_strings(v, depth + 1)
    elif isinstance(obj, dict):
        for v in obj.values():
            yield from walk_strings(v, depth + 1)


def frontmatter_description(path: str) -> Optional[str]:
    """`description:` from a SKILL.md / command .md YAML front matter (folded blocks supported)."""
    try:
        with open(path, encoding='utf-8') as f:
            text = f.read(6000)
    except Exception:
        return None
    m = re.match(r'^---\s*\n([\s\S]*?)\n---', text)
    if not m:
        return None
    lines = m.group(1).split('\n')
    for i, line in enumerate(lines):
        mm = re.match(r'^description:\s*(.*)$', line)
        if not mm:
            continue
        val = mm.group(1).strip()
        if val in ('>', '|', '>-', '|-', '>+', '|+', ''):
            block = []
            for nxt in lines[i + 1:]:
                if nxt.startswith(' ') or nxt.startswith('\t'):
                    block.append(nxt.strip())
                else:
                    break
            val = ' '.join(block)
        return re.sub(r'^["\']+|["\']+$', '', val) or None
    return None


# ---- stdin -----------------------------------------------------------------------------------

_stdin_override: Optional[str] = None
_stdin_cache: Optional[str] = None


def set_stdin(raw: Optional[str]) -> None:
    """Hand every later read_stdin() this text instead of stdin (None: back to stdin). The
    prompt-time controller reads the hook payload once and runs each helper in-process on it."""
    global _stdin_override
    _stdin_override = raw


def read_stdin() -> str:
    """The hook payload on stdin, or '' when there is none (a terminal, or a closed stdin). Read once
    and kept, so several readers in one process see the same text."""
    global _stdin_cache
    if _stdin_override is not None:
        return _stdin_override
    if _stdin_cache is not None:
        return _stdin_cache
    try:
        if sys.stdin is None or sys.stdin.isatty():
            _stdin_cache = ''
            return ''
        _stdin_cache = sys.stdin.buffer.read().decode('utf-8', errors='replace')
    except Exception:
        _stdin_cache = ''
    return _stdin_cache


def read_payload() -> Obj:
    """The stdin JSON object, or {} for anything else (empty, not JSON, not an object)."""
    raw = read_stdin()
    if not raw.strip():
        return {}
    try:
        v = json.loads(raw)
        return v if isinstance(v, dict) else {}
    except ValueError:
        return {}


def arg_value(args: Sequence[str], name: str) -> Optional[str]:
    """The value after `name` in args (`--days 7`), or None."""
    args = list(args)
    if name in args:
        i = args.index(name)
        if i < len(args) - 1:
            return args[i + 1]
    for a in args:
        if a.startswith(name + '='):
            return a[len(name) + 1:]
    return None


def dumps(v: Any, indent: Optional[int] = None) -> str:
    """JSON the way JSON.stringify writes it: no spaces after separators unless indented, no ASCII escaping."""
    if indent:
        return json.dumps(v, indent=indent, ensure_ascii=False, default=_json_default)
    return json.dumps(v, separators=(',', ':'), ensure_ascii=False, default=_json_default)


def _json_default(v: Any) -> Any:
    if isinstance(v, (set, frozenset)):
        return list(v)
    if isinstance(v, Decimal):
        return float(v)
    raise TypeError(f'not JSON: {type(v).__name__}')


def monotonic_ms() -> float:
    return time.perf_counter() * 1000


def write(text: str = '') -> None:
    """A line on stdout (UTF-8 whatever the console says)."""
    out = sys.stdout
    try:
        out.write(text + '\n')
    except UnicodeEncodeError:
        out.buffer.write((text + '\n').encode('utf-8'))


def lines_of(text: str) -> List[str]:
    return text.split('\n')
