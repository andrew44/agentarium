"""Shared configuration. Read once per hook run from environment variables.

Everything here applies to every platform. Platform-specific settings live in the adapter
that needs them, so changing one platform's settings cannot affect the other.
"""
from __future__ import annotations

from . import profile as _profile  # noqa: F401  fills unset AGENTARIUM_* settings from config.json and the profile

import json
import os
from dataclasses import dataclass, field, replace
from typing import Dict

DEFAULT_LLM_URL = 'https://api.openai.com/v1/chat/completions'


def _float_env(name: str, fallback: float, cap: float) -> float:
    try:
        v = float(os.environ.get(name, str(fallback)))
    except ValueError:
        return fallback
    return min(v, cap) if v == v and v not in (float('inf'), float('-inf')) else fallback


def _load_skill_map(path: str) -> Dict[str, str]:
    try:
        if path and os.path.isfile(path):
            with open(path, encoding='utf-8') as f:
                data = json.load(f)
            return {str(k).lower(): str(v).lower() for k, v in data.items()}
    except Exception:
        pass   # a broken map is ignored
    return {}


def data_dir() -> str:
    """The data folder: AGENTARIUM_HOME, else ~/.agentarium. Everything agentarium keeps lives here."""
    return os.environ.get('AGENTARIUM_HOME') or os.path.join(os.path.expanduser('~'), '.agentarium')


def default_db_path() -> str:
    """till's database: AGENTARIUM_DB, else till.db in the data folder."""
    return os.environ.get('AGENTARIUM_DB') or os.path.join(data_dir(), 'till.db')


@dataclass
class Settings:
    db_path: str
    store_prompt: bool = False
    skill_map: Dict[str, str] = field(default_factory=dict)
    llm_enabled: bool = False
    llm_url: str = DEFAULT_LLM_URL
    llm_key: str = ''
    llm_model: str = 'gpt-4o-mini'
    llm_timeout: float = 12   # seconds


def settings(**over) -> Settings:
    return replace(Settings(db_path=over.pop('db_path')), **over)


def llm_usable(s: Settings) -> bool:
    if not s.llm_enabled:
        return False
    return bool(s.llm_key) or s.llm_url != DEFAULT_LLM_URL   # local endpoints need no key


def load_settings() -> Settings:
    e = os.environ
    return Settings(
        db_path=default_db_path(),
        store_prompt=e.get('AGENTARIUM_STORE_PROMPT') == '1',
        skill_map=_load_skill_map(e.get('AGENTARIUM_SKILL_MAP', '')),
        llm_enabled=e.get('AGENTARIUM_LLM') == '1',
        llm_url=e.get('AGENTARIUM_LLM_URL', DEFAULT_LLM_URL),
        llm_key=e.get('AGENTARIUM_LLM_KEY') or e.get('OPENAI_API_KEY') or '',
        llm_model=e.get('AGENTARIUM_LLM_MODEL', 'gpt-4o-mini'),
        llm_timeout=_float_env('AGENTARIUM_LLM_TIMEOUT', 12, 15),
    )
