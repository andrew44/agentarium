"""The common platform interface every adapter implements.

Adapters translate. They turn a platform's hook payloads, transcripts and file layout into the
engine's platform-neutral evidence (agentarium/engine/evidence.py) and declare what the platform
can do. They must not score, classify or price anything themselves.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

from ..engine.evidence import SessionEvidence, ToolCall, prompt
from ..util import anon_session_id, dumps, first, is_obj
from .capabilities import ALL_CAPABILITIES, BILLING_UNKNOWN, NONE, PARTIAL, Capability, Support, available, support

Obj = Dict[str, Any]

# The shared lifecycle every platform's hook events are translated into (TelemetryEngine's event types).
LIFECYCLE = ('session_start', 'prompt', 'tool_call', 'tool_result', 'turn_end', 'session_end')

ToolOutput = Dict[str, str]
"""What a finished tool call put in front of the model, by stream: {stdout, stderr}. A platform with one
stream puts it all in stdout."""


class PlatformAdapter:
    name = 'generic'
    billing_model: str = BILLING_UNKNOWN

    def __init__(self) -> None:
        self.capabilities: Dict[str, Support] = {}

    # ---- capability queries (used by the engine) --------------------------------------
    def support(self, cap: str) -> Support:
        return self.capabilities.get(cap) or support(NONE, 'not declared')

    def supports(self, cap: str) -> bool:
        return available(self.support(cap))

    def capability_report(self) -> Dict[str, Dict[str, str]]:
        return {c: {'level': self.support(c).level, 'note': self.support(c).note} for c in ALL_CAPABILITIES}

    # ---- translation (overridden per platform) ----------------------------------------
    def session_id(self, payload: Obj) -> str:
        sid = first(payload, ['session_id', 'sessionId'])
        if not sid and is_obj(payload.get('session')):
            sid = payload['session'].get('id')
        return str(sid) if sid else anon_session_id(payload.get('cwd'))

    def event(self, payload: Obj, mode: str) -> str:
        """Normalised event: 'prompt', 'tool', 'turn_end' or 'session_end'."""
        return mode if mode in ('prompt', 'tool') else 'session_end'

    def lifecycle(self, payload: Obj, mode: str) -> str:
        """Which shared lifecycle event this hook payload is. Platforms override this with their own
        event names; the default goes by the hook runner's mode."""
        if mode == 'prompt':
            return 'prompt'
        if mode == 'tool':
            return 'tool_result'
        if mode in ('pre-tool', 'guard'):
            return 'tool_call'
        if mode == 'start':
            return 'session_start'
        return 'session_end'

    def session_model(self, payload: Obj) -> Optional[str]:
        """The model this session is on, when the platform lets a hook find out; None when it doesn't."""
        return None

    def session_route(self, payload: Obj) -> Dict[str, Optional[str]]:
        """The model a request ran on and, when a router picked it for the user (Copilot Fusion), that
        router's id; router is None when the user picked the model."""
        return {'model': self.session_model(payload), 'router': None}

    def tool_ok(self, payload: Obj) -> Optional[bool]:
        """Did a finished tool call succeed? None when the platform doesn't say."""
        r = payload.get('tool_response', payload.get('toolResponse'))
        if is_obj(r) and isinstance(r.get('success'), bool):
            return r['success']
        if is_obj(r) and (r.get('is_error') is True or r.get('isError') is True):
            return False
        return None

    def tool_result_chars(self, payload: Obj) -> Optional[int]:
        """Characters of output a finished tool call put into the context (None when the payload has none)."""
        r = first(payload, ['tool_response', 'toolResponse', 'toolResult', 'tool_result'])
        if r is None:
            return None
        if isinstance(r, str):
            return len(r)
        if not is_obj(r):
            return len(dumps(r))
        if isinstance(r.get('textResultForLlm'), str):            # Copilot
            return len(r['textResultForLlm'])
        if isinstance(r.get('stdout'), str) or isinstance(r.get('stderr'), str):
            return len(str(r.get('stdout') or '')) + len(str(r.get('stderr') or ''))
        if is_obj(r.get('file')) and isinstance(r['file'].get('content'), str):   # Claude Code Read
            return len(r['file']['content'])
        if isinstance(r.get('content'), str):
            return len(r['content'])
        return len(dumps(r))

    def tool_output(self, payload: Obj) -> Optional[ToolOutput]:
        """The text a successful tool call returned to the model, or None (no text, an image, or a failed call)."""
        return None

    def shell_result_limit(self) -> Optional[int]:
        """The most characters of a shell result the platform passes to the model (it cuts the rest), or
        None if it doesn't say. A saving is only counted up to what the model would have read."""
        return None

    def base_evidence(self, payload: Obj, mode: str) -> SessionEvidence:
        return SessionEvidence(session_id=self.session_id(payload), platform=self.name, cwd=payload.get('cwd'),
                               event=self.event(payload, mode), billing_model=self.billing_model)

    def prompt_evidence(self, payload: Obj) -> SessionEvidence:
        ev = self.base_evidence(payload, 'prompt')
        text = first(payload, ['prompt', 'userPrompt'], '')
        if text:
            ev.prompts.append(prompt(str(text)))
        return ev

    def tool_call(self, payload: Obj) -> Optional[ToolCall]:
        """One tool-call event -> a normalised ToolCall (None if not applicable)."""
        return None

    def session_evidence(self, payload: Obj) -> Optional[SessionEvidence]:
        """Full replay of the session (from a transcript), or None when the platform has none."""
        return None

    def skill_description(self, name: str, cwd: Optional[str]) -> Optional[str]:
        return None

    # ---- hook output (each platform has its own JSON shape; None = cannot express it) -----
    def deny_tool(self, reason: str) -> Optional[Obj]:
        """Pre-tool hook output that refuses the call and tells the model why."""
        return None

    def ask_tool(self, reason: str) -> Optional[Obj]:
        """Pre-tool hook output that asks the user to confirm the call first (None: the platform can't ask)."""
        return None

    def block_prompt(self, reason: str) -> Optional[Obj]:
        """Prompt hook output that stops the prompt and shows the user why."""
        return None

    def notify(self, message: str) -> Optional[Obj]:
        """Hook output that shows the user a notice without blocking anything."""
        return None

    def interrupt(self, reason: str) -> Optional[Obj]:
        """Hook output that ends the agent's turn now (it stops working and waits for the user)."""
        return None

    def add_context(self, text: str) -> Optional[Obj]:
        """Prompt hook output that adds a note for the model to read alongside the user's prompt."""
        return None

    def replace_output(self, payload: Obj, out: ToolOutput) -> Optional[Obj]:
        """Post-tool hook output that shows the model `out` in place of what the call returned (None: the
        platform can't replace a result). The call has already run: only what the model reads changes."""
        return None

    def skill_roots(self, cwd: Optional[str]) -> List[str]:
        return []


class GenericAdapter(PlatformAdapter):
    """Used for an unknown source, or when a platform adapter fails to load. Declares nothing, so
    the engine records prompts by session id and nothing else."""

    def __init__(self, name: str = 'generic') -> None:
        super().__init__()
        self.name = name
        self.capabilities = {Capability.HOOKS: support(PARTIAL, 'unknown platform')}
