"""Capability registry: which adapters exist and what each can do.

Each adapter is built on first use, independently, so a broken adapter only affects its own
platform. The engine then falls back to GenericAdapter for that source.
"""
from __future__ import annotations

from typing import Callable, Dict, Optional

from .adapter import GenericAdapter, PlatformAdapter
from .capabilities import BILLING_COPILOT_PREMIUM_REQUESTS


def _claude() -> PlatformAdapter:
    from ..adapters.claude_code import ClaudeCodeAdapter
    return ClaudeCodeAdapter()


def _copilot() -> PlatformAdapter:
    from ..adapters.copilot import CopilotAdapter
    return CopilotAdapter()


def _vscode() -> PlatformAdapter:
    from ..adapters.vscode import VSCodeAdapter
    return VSCodeAdapter()


ADAPTERS: Dict[str, Callable[[], PlatformAdapter]] = {'claude-code': _claude, 'copilot': _copilot, 'vscode': _vscode}
ALIASES: Dict[str, str] = {
    'claude': 'claude-code', 'claudecode': 'claude-code', 'github-copilot': 'copilot',
    'copilot-cli': 'copilot', 'vscode-copilot': 'vscode', 'vs-code': 'vscode',
    # The Copilot app is built on Copilot CLI and runs the same plugin hooks (copilot-hooks.json
    # passes `copilot`), so it shares the CLI's adapter until the app documents a payload of its own.
    'copilot-app': 'copilot', 'copilot-desktop': 'copilot',
}

cache: Dict[str, PlatformAdapter] = {}
load_errors: Dict[str, str] = {}


def canonical(name: Optional[str]) -> str:
    n = (name or 'claude-code').strip().lower()
    return ALIASES.get(n, n)


def get_adapter(name: Optional[str]) -> PlatformAdapter:
    key = canonical(name)
    if key in cache:
        return cache[key]
    make = ADAPTERS.get(key)
    if not make:
        adapter: PlatformAdapter = GenericAdapter(key)
    else:
        try:
            adapter = make()
        except Exception as e:                      # isolate: never break the other platform
            load_errors[key] = f'{type(e).__name__}: {e}'
            adapter = GenericAdapter(key)
    cache[key] = adapter
    return adapter


def premium_billed(source: Optional[str]) -> bool:
    """Billed in Copilot premium requests (Copilot CLI, VS Code): no token prices and no transcript agentarium can read."""
    return get_adapter(source).billing_model == BILLING_COPILOT_PREMIUM_REQUESTS


def report() -> Dict[str, dict]:
    out = {}
    for key in ADAPTERS:
        a = get_adapter(key)
        out[key] = {'adapter': type(a).__name__, 'billing_model': a.billing_model,
                    'load_error': load_errors.get(key), 'capabilities': a.capability_report()}
    return out
