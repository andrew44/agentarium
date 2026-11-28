"""Display currency (USD, EUR or GBP) for every money figure agentarium shows.

The block below is identical to the one in scripts/statusline.py, which must stay a single
self-contained file; tests/test_features.py checks they agree. All costs are computed in USD
(agentarium/engine/pricing.py) and converted only for display or for comparing with a limit.
"""
from __future__ import annotations

import math
import os
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Dict, Optional, Tuple

from .pricing import cfg as _load_cfg

# BEGIN CURRENCY
# Display currency: USD, EUR or GBP (default). Chosen by AGENTARIUM_CURRENCY, then "currency" in
# statusline.json; "$", "€", "£", "usd", "euro", "pounds" ... are accepted too. Prices are in USD
# and converted at the rate in AGENTARIUM_USD_EUR / AGENTARIUM_USD_GBP, then "usd_eur" /
# "usd_gbp" in statusline.json, then the defaults below (`statusline.py --update-rate` saves
# today's rates).
CURRENCIES: Dict[str, Tuple[str, Optional[str], float]] = {
    'USD': ('$', None, 1.0), 'EUR': ('€', 'usd_eur', 0.86), 'GBP': ('£', 'usd_gbp', 0.76),
}
DEFAULT_CURRENCY = 'GBP'
CURRENCY_ALIASES: Dict[str, str] = {
    '$': 'USD', 'US$': 'USD', 'DOLLAR': 'USD', 'DOLLARS': 'USD', '€': 'EUR', 'EURO': 'EUR',
    'EUROS': 'EUR', '£': 'GBP', 'POUND': 'GBP', 'POUNDS': 'GBP', 'STERLING': 'GBP',
}


def currency_code(value: Any) -> Optional[str]:
    """'eur', '€', 'Euro' ... -> 'EUR'; None if not a supported currency."""
    v = str('' if value is None else value).strip().upper()
    v = CURRENCY_ALIASES.get(v, v)
    return v if v in CURRENCIES else None


def _positive(v: Any) -> Optional[float]:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) and x > 0 else None


def currency(cfg: Optional[Dict[str, Any]]) -> Tuple[str, str, float]:
    """-> (code, symbol, units of that currency per US dollar)."""
    c = cfg or {}
    code = currency_code(os.environ.get('AGENTARIUM_CURRENCY')) or currency_code(c.get('currency')) or DEFAULT_CURRENCY
    symbol, key, rate = CURRENCIES[code]
    if key:
        for v in (os.environ.get('AGENTARIUM_' + key.upper()), c.get(key)):
            if v not in (None, '') and _positive(v) is not None:
                rate = _positive(v)
                break
    return code, symbol, rate


def format_money(amount: Any, symbol: str) -> str:
    """'£12.50', or whole units above 25: '£1,235'."""
    try:
        a = float(amount or 0)
    except (TypeError, ValueError):
        a = 0.0
    if not math.isfinite(a):
        a = 0.0
    sign = '-' if a < 0 else ''
    # under half a penny: one significant figure ('£0.004'), since '£0.00' reads as nothing at all
    if 0 < abs(a) < 0.005:
        v = float(f'{abs(a):.1g}')
        digits = min(20, 1 - math.floor(math.log10(v)))
        return sign + symbol + format(Decimal(v).quantize(Decimal(1).scaleb(-digits), rounding=ROUND_HALF_UP), 'f').rstrip('0')
    digits = 0 if abs(a) > 25 else 2
    q = Decimal(abs(a)).quantize(Decimal(1).scaleb(-digits), rounding=ROUND_HALF_UP)
    return sign + symbol + format(q, f',.{digits}f')
# END CURRENCY


def current(config: Optional[Dict[str, Any]] = None) -> Tuple[str, str, float]:
    """(code, symbol, rate per USD) from the environment and ~/.agentarium/statusline.json."""
    return currency(_load_cfg() if config is None else config)
