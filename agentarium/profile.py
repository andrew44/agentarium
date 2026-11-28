"""Profiles and the config file: a few dozen switches, set with one word.

Every helper still reads its own AGENTARIUM_* environment variable. This module fills in the
ones you haven't set, before any helper reads them, from (strongest first):

  1. the environment itself                          always wins
  2. ~/.agentarium/config.json "settings"            your own defaults, in one file
  3. the profile, the first of:
       AGENTARIUM_PROFILE                            in the environment
       the budget phase                              opted in with "budget_profile" (AGENTARIUM_BUDGET_PROFILE):
                                                     once today's budget passes its warning share,
                                                     that profile for the rest of the day (budget.py marks it)
       config.json "projects"                        by folder: the longest path prefix of the working
                                                     folder ("~" works); a key without a slash matches
                                                     AGENTARIUM_PROJECT
       config.json "profile"                         everywhere else
       frugal     route down harder, never up; pause floods, loops, carried context and needless subagents;
                  pause pastes from 5,000 tokens; confirm instruction-file edits mid-session; warn at 70%
       balanced   the defaults (the same as no profile)
       quality    never below Sonnet, Fable for reasoning; guard-rails warn instead of pausing;
                  no budget squeeze (the budget's hard pause still applies)

config.json:
  { "profile": "balanced",
    "projects": { "~/work/api": "quality", "~/scratch": "frugal" },
    "settings": { "budget_daily": 20, "budget_profile": "frugal", "currency": "USD", "AGENTARIUM_DIET_MAX_KB": 128 } }
A lower-case key is a AGENTARIUM_ name without the prefix ("budget_daily" = AGENTARIUM_BUDGET_DAILY).

`agentarium profile` shows what is in effect and where each value came from. This file must not
import anything from agentarium/ (util.py imports it, for its side effect, before anything else).
"""
from __future__ import annotations

import json
import os
import re
from datetime import date
from typing import Any, Dict, MutableMapping, Optional

PROFILES: Dict[str, Dict[str, str]] = {
    'frugal': {
        'AGENTARIUM_ROUTER_TIERS': 'SIMPLE=haiku,MEDIUM=haiku,COMPLEX=sonnet,REASONING=opus',
        'AGENTARIUM_SOMMELIER_UP': 'off',
        'AGENTARIUM_BUDGET_WARN': '70',
        'AGENTARIUM_DIET': 'block',
        'AGENTARIUM_GROUNDHOG': 'block',
        'AGENTARIUM_BALLAST': 'block',
        'AGENTARIUM_BALLAST_MIN_TOKENS': '40000',
        'AGENTARIUM_HOLDUP_MIN_TOKENS': '5000',
        'AGENTARIUM_CACHEBUSTER': 'ask',
        'AGENTARIUM_TOOMANYCOOKS': 'block',
    },
    'balanced': {},
    'quality': {
        'AGENTARIUM_ROUTER_TIERS': 'SIMPLE=sonnet,MEDIUM=sonnet,COMPLEX=opus,REASONING=fable',
        'AGENTARIUM_SOMMELIER_BUDGET': 'off',
        'AGENTARIUM_DIET': 'warn',
        'AGENTARIUM_GROUNDHOG': 'warn',
        'AGENTARIUM_BALLAST': 'warn',
        'AGENTARIUM_HOLDUP': 'warn',
    },
}


def _home() -> str:
    return os.environ.get('AGENTARIUM_HOME') or os.path.join(os.path.expanduser('~'), '.agentarium')


def config_file() -> str:
    return os.path.join(_home(), 'config.json')


def phase_file() -> str:
    """Where budget.py marks the day a budget passed its warning share: {"day": "YYYY-MM-DD", "pct": 84}."""
    return os.path.join(_home(), 'budget_phase.json')


def in_budget_phase(file: Optional[str] = None, d: Optional[date] = None) -> bool:
    """True when today's budget has passed its warning share (the phase file is from today)."""
    try:
        with open(file or phase_file(), encoding='utf-8') as f:
            v = json.load(f)
        return isinstance(v, dict) and v.get('day') == (d or date.today()).isoformat()
    except Exception:
        return False


def project_profile(projects: Any, cwd: str, name: str = '') -> Optional[Dict[str, str]]:
    """The "projects" entry for `cwd`: the longest folder prefix, or a bare name equal to `name`."""
    if not isinstance(projects, dict):
        return None
    here = os.path.abspath(cwd)
    best: Optional[Dict[str, Any]] = None
    for key, v in projects.items():
        if not isinstance(v, str):
            continue
        length = -1
        if re.search(r'[\\/~]', key):
            path = os.path.join(os.path.expanduser('~'), key[1:].lstrip('/\\')) if key == '~' or key[:2] in ('~/', '~\\') else key
            folder = os.path.abspath(path)
            if here == folder or here.startswith(folder if folder.endswith(os.sep) else folder + os.sep):
                length = len(folder)
        elif name and key == name:
            length = 0
        if length >= 0 and (best is None or length > best['len']):
            best = {'key': key, 'profile': v.strip().lower(), 'len': length}
    return {'key': best['key'], 'profile': best['profile']} if best else None


def env_name(key: str) -> Optional[str]:
    """'budget_daily' -> 'AGENTARIUM_BUDGET_DAILY'; upper-case names pass through."""
    k = key.strip()
    if re.fullmatch(r'AGENTARIUM_[A-Z0-9_]+', k):
        return k
    if re.fullmatch(r'[a-z][a-z0-9_]*', k):
        return f'AGENTARIUM_{k.upper()}'
    return None


def resolve(env: Optional[MutableMapping[str, str]] = None, file: Optional[str] = None, cwd: Optional[str] = None,
            phase: Optional[str] = None) -> Dict[str, Any]:
    """What the environment would be after filling in: each value and where it came from.
    -> {profile, from, project, values: {NAME: {value, from}}, errors}. Pure, but for reading the
    config file and the phase file."""
    env = os.environ if env is None else env
    file = file or config_file()
    errors = []
    cfg: Dict[str, Any] = {}
    try:
        with open(file, encoding='utf-8') as f:
            v = json.load(f)
        if isinstance(v, dict):
            cfg = v
    except FileNotFoundError:
        pass
    except Exception:
        errors.append(f'{file}: not valid JSON, ignored')
    settings = cfg.get('settings') if isinstance(cfg.get('settings'), dict) else {}

    def setting(name: str) -> str:
        up = f'AGENTARIUM_{name.upper()}'
        return str(env.get(up) or settings.get(name) or settings.get(up) or '').strip()

    proj = project_profile(cfg.get('projects'), cwd or os.getcwd(), setting('project'))
    phased = setting('budget_profile').lower()
    profile, source = None, None
    if (env.get('AGENTARIUM_PROFILE') or '').strip():
        profile, source = env['AGENTARIUM_PROFILE'].strip().lower(), 'env'
    elif phased and in_budget_phase(phase):
        profile, source = phased, 'phase'
    elif proj:
        profile, source = proj['profile'], 'project'
    elif isinstance(cfg.get('profile'), str) and cfg['profile'].strip():
        profile, source = cfg['profile'].strip().lower(), 'config'
    if profile and profile not in PROFILES:
        errors.append(f'unknown profile "{profile}" (frugal, balanced or quality)')
    values: Dict[str, Dict[str, str]] = {}
    for k, v in PROFILES.get(profile or '', {}).items():
        values[k] = {'value': v, 'from': 'profile'}
    for k, v in settings.items():
        name = env_name(k)
        if not name or v is None or isinstance(v, (dict, list)):
            errors.append(f'settings.{k}: not a AGENTARIUM_ setting, ignored')
            continue
        values[name] = {'value': _str(v), 'from': 'config'}
    for k, v in env.items():
        if k.startswith('AGENTARIUM_') and v not in (None, ''):
            values[k] = {'value': v, 'from': 'env'}
    return {'profile': profile, 'from': source, 'project': proj['key'] if source == 'project' and proj else None,
            'values': values, 'errors': errors}


def _str(v: Any) -> str:
    """A JSON setting as the string JavaScript's String() would give (true, 20, 0.5)."""
    if isinstance(v, bool):
        return 'true' if v else 'false'
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


FILLED = set()
"""The names apply_profile filled in for this process (so `agentarium profile` can tell them apart)."""


def apply_profile(env: Optional[MutableMapping[str, str]] = None) -> None:
    """Fill in the unset AGENTARIUM_* variables from the config file and the profile. Never raises."""
    target = os.environ if env is None else env
    try:
        r = resolve(target)
        for k, entry in r['values'].items():
            if entry['from'] == 'env':
                continue
            target[k] = entry['value']
            if target is os.environ:
                FILLED.add(k)
    except Exception:
        pass   # a broken config file never stops a hook


apply_profile()
