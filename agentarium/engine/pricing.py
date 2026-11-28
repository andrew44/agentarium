"""Cost calculation for token-billed platforms (Anthropic). Platform-independent.

Overrides come from the same place as the status line's: "prices" in ~/.agentarium/statusline.json
(or $AGENTARIUM_HOME/statusline.json). Converting to the display currency: engine/currency.py.

Copilot bills premium requests, not tokens: nothing here is ever applied to Copilot sessions.
"""
from __future__ import annotations

import json
import math
import os
import re
from pathlib import Path
from typing import Any, Dict, Iterable, Optional, Tuple

from .evidence import TokenUsage

Obj = Dict[str, Any]


def cfg() -> Obj:
    path = os.path.join(os.environ.get('AGENTARIUM_HOME') or os.path.join(os.path.expanduser('~'), '.agentarium'), 'statusline.json')
    try:
        with open(path, encoding='utf-8') as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


# Per-model prices come from data/model-prices.json (refreshed weekly from Claude's pricing page by
# .github/workflows/update-prices.yml). The lookup below mirrors scripts/statusline.py, which must
# stay a single file and so has its own copy; tests/test_features.py checks they agree.
MODEL_PRICES_FILE = str(Path(__file__).resolve().parent.parent.parent / 'data' / 'model-prices.json')
FAST_MULTIPLIER = 2.0            # usage.speed == "fast": fast mode bills 2x the standard rates
CACHE_WRITE_5M = 1.25            # x input, when a model has no listed rate
CACHE_WRITE_1H = 2.0
CACHE_READ = 0.1
# Rough fallbacks (input, output) for models not in the file.
PRICES: Dict[str, Tuple[float, float]] = {
    'opus': (5.0, 25.0), 'sonnet': (3.0, 15.0), 'haiku': (1.0, 5.0), 'gpt': (2.5, 10.0), 'gemini': (1.25, 10.0),
}
DEFAULT_PRICE: Tuple[float, float] = (3.0, 15.0)
FAMILIES = 'fable|mythos|opus|sonnet|haiku'
FAMILY_FIRST = re.compile(rf'({FAMILIES})[\s_-]*(\d+)(?:[.-](\d)(?!\d))?')
VERSION_FIRST = re.compile(rf'(\d+)[.-](\d)(?!\d)[\s_-]*({FAMILIES})')
_price_cache: Optional[Obj] = None

Rates = Dict[str, Any]   # input, output, cache_write_5m, cache_write_1h, cache_read (USD per million), long_context?


def model_prices() -> Obj:
    global _price_cache
    if _price_cache is None:
        try:
            with open(MODEL_PRICES_FILE, encoding='utf-8') as f:
                data = json.load(f)
            _price_cache = data['models'] if isinstance(data, dict) and isinstance(data.get('models'), dict) else {}
        except Exception:
            _price_cache = {}
    return _price_cache


def claude_model_id(model: Optional[str]) -> Optional[str]:
    """'Opus 5.5' / 'claude-opus-5-5[1m]' -> 'claude-opus-5-5'; 'claude-3-5-haiku-2024..' -> 'claude-3-5-haiku'."""
    m = (model or '').lower()
    hit = VERSION_FIRST.search(m)
    if hit:
        return f'claude-{hit.group(1)}-{hit.group(2)}-{hit.group(3)}'
    hit = FAMILY_FIRST.search(m)
    if not hit:
        return None
    family, major, minor = hit.group(1), int(hit.group(2)), hit.group(3)
    ver = f'{major}-{minor}' if minor and minor != '0' else f'{major}'
    return f'claude-{ver}-{family}' if major < 4 else f'claude-{family}-{ver}'


def _flat(pin: float, pout: float, pread: Optional[float] = None) -> Rates:
    return {'input': pin, 'output': pout, 'cache_write_5m': pin * CACHE_WRITE_5M, 'cache_write_1h': pin * CACHE_WRITE_1H,
            'cache_read': pin * CACHE_READ if pread is None else pread}


def _dashed(s: str) -> str:
    return re.sub(r'[\s._]+', '-', s.lower())


def _num(v: Any) -> float:
    if isinstance(v, bool):
        raise TypeError(f'not a number: {v}')
    if isinstance(v, (int, float)):
        n = float(v)
    elif isinstance(v, str) and v.strip():
        n = float(v)
    else:
        raise TypeError(f'not a number: {v}')
    if not math.isfinite(n):
        raise TypeError(f'not a number: {v}')
    return n


def rates_for(model: Optional[str], config: Optional[Obj] = None) -> Rates:
    """Per-million-token USD rates: input, output, cache_write_5m, cache_write_1h, cache_read (and
    long_context when the model has a long-prompt tier). Order: user overrides in statusline.json
    ("prices", most specific key wins), then the data file, then family fallbacks."""
    c = config if config is not None else cfg()
    m = _dashed(model or '')
    best = None
    prices = c.get('prices') if isinstance(c.get('prices'), dict) else {}
    for k, v in prices.items():
        try:
            key = _dashed(str(k))
            if key and isinstance(v, list) and re.search(rf'(?<![a-z0-9]){re.escape(key)}(?![0-9])', m) and \
                    (best is None or len(key) > len(best[0])):
                best = (key, _num(v[0]), _num(v[1]), _num(v[2]) if len(v) > 2 else None)
        except (TypeError, ValueError, IndexError):
            pass   # a malformed override is ignored
    if best:
        return _flat(best[1], best[2], best[3])
    entry = model_prices().get(claude_model_id(model) or '')
    if isinstance(entry, dict):
        try:
            pin = _num(entry.get('input'))
            rates: Rates = {
                'input': pin, 'output': _num(entry.get('output')),
                'cache_write_5m': _num(entry['cache_write_5m'] if entry.get('cache_write_5m') is not None else pin * CACHE_WRITE_5M),
                'cache_write_1h': _num(entry['cache_write_1h'] if entry.get('cache_write_1h') is not None else pin * CACHE_WRITE_1H),
                'cache_read': _num(entry['cache_read'] if entry.get('cache_read') is not None else pin * CACHE_READ),
            }
            if isinstance(entry.get('long_context'), dict):
                rates['long_context'] = entry['long_context']
            return rates
        except (TypeError, ValueError):
            pass   # fall through to the family prices
    pin, pout = DEFAULT_PRICE
    for key, val in PRICES.items():
        if key in m:
            pin, pout = val
            break
    return _flat(pin, pout)


def usage_cost_usd(u: TokenUsage, model: Optional[str], config: Optional[Obj] = None) -> float:
    """Cost in USD of one request's usage (same rules as scripts/statusline.py usage_cost_usd)."""
    r = rates_for(model, config)
    w1h = min(u.cache_creation_1h_tokens, u.cache_creation_tokens)
    w5m = u.cache_creation_tokens - w1h
    lc = r.get('long_context')
    if lc:
        try:
            threshold = int(float(lc.get('threshold') or 0))
        except (TypeError, ValueError):
            threshold = 0
        if u.input_tokens + u.cache_creation_tokens + u.cache_read_tokens > threshold:
            r = dict(r)
            for k, v in lc.items():
                if k != 'threshold':
                    try:
                        r[k] = float(v)
                    except (TypeError, ValueError):
                        r[k] = float('nan')
    usd = (u.input_tokens * r['input'] + u.output_tokens * r['output'] + w5m * r['cache_write_5m'] +
           w1h * r['cache_write_1h'] + u.cache_read_tokens * r['cache_read']) / 1e6
    return usd * FAST_MULTIPLIER if u.fast else usd


def session_cost_usd(records: Iterable[Tuple[str, TokenUsage]], config: Optional[Obj] = None) -> float:
    """Sum over (model, usage) per request: rates depend on the model and on the request size."""
    c = config if config is not None else cfg()
    return sum(usage_cost_usd(u, m, c) for m, u in records)
