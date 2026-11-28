"""agentarium: one shared engine for AI coding assistants, with an adapter per platform.

Layout (see docs/architecture.md):
  agentarium/engine/     shared, platform-independent logic (classifier, LLM step, usage store)
  agentarium/services/   the intelligence engine: Cost, Telemetry, Outcome, Policy and Insights engines
  agentarium/platform/   the common platform interface and the capability registry
  agentarium/adapters/   Claude Code, Copilot CLI and VS Code adapters (translation only, no business logic)
  agentarium/config.py   shared configuration
  agentarium/util.py     shared utilities

Python 3.9+, standard library only (SQLite through sqlite3). No packages to install.
"""
from __future__ import annotations

import json
from pathlib import Path


def _version() -> str:
    """The plugin's version, from its manifest, which the version workflow bumps, so it can't drift."""
    try:
        return str(json.loads((Path(__file__).resolve().parent.parent / 'plugin.json').read_text('utf-8'))['version'])
    except Exception:
        return 'unknown'


VERSION: str = _version()
