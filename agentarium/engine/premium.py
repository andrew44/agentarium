"""Copilot premium requests per prompt: the model's multiplier.

Copilot bills each prompt as premium requests, the model's multiplier times one, against a monthly
allowance. Hooks don't carry the model, so the Copilot adapter reads it from Copilot's own session
state when it can (adapters/copilot.py `session_model`), and this module turns it into a
multiplier. The multipliers are yours to set: GitHub changes them, and lists them per plan, so no
table ships here.

  AGENTARIUM_COPILOT_MULTIPLIERS   per model, e.g. "claude-haiku-4.5=0.33,gpt-4.1=0,claude-opus=10"
                                   (a key matches a model id that contains it; the longest key wins)
  AGENTARIUM_COPILOT_MULTIPLIER    every other model, and prompts whose model isn't known (default 1)

A multiplier is a count of premium requests, never tokens or money.
"""
from __future__ import annotations

import math
import os
import re
from typing import Dict, Optional


def _num(v: Optional[str]) -> Optional[float]:
    s = (v or '').strip()
    if not s:
        return None
    try:
        n = float(s)
    except ValueError:
        return None
    return n if math.isfinite(n) and n >= 0 else None


def multipliers(raw: Optional[str] = None) -> Dict[str, float]:
    """AGENTARIUM_COPILOT_MULTIPLIERS as a map, lower-cased keys; bad entries are skipped."""
    raw = os.environ.get('AGENTARIUM_COPILOT_MULTIPLIERS', '') if raw is None else raw
    out: Dict[str, float] = {}
    for part in raw.split(','):
        i = part.rfind('=')
        if i <= 0:
            continue
        v = _num(part[i + 1:])
        if v is not None:
            out[part[:i].strip().lower()] = v
    return out


def default_multiplier() -> float:
    """AGENTARIUM_COPILOT_MULTIPLIER, else 1."""
    v = _num(re.sub(r'x$', '', os.environ.get('AGENTARIUM_COPILOT_MULTIPLIER') or '', flags=re.I))
    return 1.0 if v is None else v


def multiplier_for(model: Optional[str]) -> Dict[str, object]:
    """Premium requests one prompt on `model` uses, and whether that came from your per-model map."""
    m = str(model or '').strip().lower()
    if m:
        mp = multipliers()
        if m in mp:
            return {'multiplier': mp[m], 'known': True}
        best = None
        for k, v in mp.items():
            if k in m and (best is None or len(k) > len(best[0])):
                best = (k, v)
        if best:
            return {'multiplier': best[1], 'known': True}
    return {'multiplier': default_multiplier(), 'known': False}
