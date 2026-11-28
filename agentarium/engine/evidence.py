"""The engine's platform-neutral session schema.

Every adapter produces these objects; the engine only ever reads these, never raw platform
payloads. Usage is None when the platform does not report it (never zero-filled).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import List, Optional, Tuple

# Billing models. Kept distinct on purpose: Anthropic bills tokens, Copilot bills premium
# requests. The engine never converts one into the other or invents a money value. Defined here
# (not in agentarium/platform) so the engine loads without the platform layer;
# agentarium/platform/capabilities.py re-exports them.
BILLING_ANTHROPIC_TOKENS = 'anthropic_tokens'
BILLING_COPILOT_PREMIUM_REQUESTS = 'copilot_premium_requests'
BILLING_UNKNOWN = 'unknown'

# Normalised tool kinds. Adapters map their platform's tool names onto these.
TOOL_CODE_EDIT = 'code_edit'      # writes or edits files
TOOL_SHELL = 'shell'              # runs a command (command text is scored, never stored)
TOOL_SKILL = 'skill'              # invokes a skill
TOOL_READ = 'read'                # reads a file (path is checked by the context diet, never stored)
TOOL_OTHER = 'other'              # anything else (MCP tools etc.; the name is still checked)


@dataclass
class ToolCall:
    name: str
    kind: str = TOOL_OTHER
    command: str = ''       # shell only
    skill: str = ''         # skill only
    path: str = ''          # read and code_edit: the file it touches (checked, never stored as content)
    ranged: bool = False    # read only: an offset/limit (part of the file) was asked for


def tool_call(name: str, kind: str = TOOL_OTHER, **extra) -> ToolCall:
    return ToolCall(name=name, kind=kind, **extra)


@dataclass
class SkillUse:
    name: str
    description: Optional[str] = None


@dataclass
class Prompt:
    text: str                       # used for keyword scoring
    llm_text: Optional[str] = None  # what may be sent to the LLM classifier; None = never send
    is_command: bool = False        # slash-command invocation (counts as a prompt, not as prose)


_UNSET = object()


def prompt(text: str, llm_text=_UNSET, is_command: bool = False) -> Prompt:
    """llm_text defaults to the text itself."""
    return Prompt(text, text if llm_text is _UNSET or llm_text == '' else llm_text, is_command)


@dataclass
class TokenUsage:
    input_tokens: int = 0
    output_tokens: int = 0
    cache_creation_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_1h_tokens: int = 0   # the part of cache_creation_tokens written with the 1-hour TTL
    fast: bool = False                  # served in fast mode (priced higher); per request only


def token_usage(**u) -> TokenUsage:
    return TokenUsage(**u)


def add_usage(into: TokenUsage, other: TokenUsage) -> None:
    into.input_tokens += other.input_tokens
    into.output_tokens += other.output_tokens
    into.cache_creation_tokens += other.cache_creation_tokens
    into.cache_read_tokens += other.cache_read_tokens
    into.cache_creation_1h_tokens += other.cache_creation_1h_tokens


def total_tokens(u: TokenUsage) -> int:
    return u.input_tokens + u.output_tokens + u.cache_creation_tokens + u.cache_read_tokens


@dataclass
class SessionEvidence:
    session_id: str
    platform: str
    cwd: Optional[str] = None
    event: str = 'prompt'          # prompt | tool | turn_end | session_end
    complete: bool = False         # True = full replay of the session (scores replace stored ones)
    prompts: List[Prompt] = field(default_factory=list)
    tool_calls: List[ToolCall] = field(default_factory=list)
    skills: List[SkillUse] = field(default_factory=list)
    usage: Optional[TokenUsage] = None
    usage_records: List[Tuple[str, TokenUsage]] = field(default_factory=list)   # (model, usage) per request
    model: Optional[str] = None    # last model used
    billing_model: str = BILLING_UNKNOWN


def session_evidence(**e) -> SessionEvidence:
    return SessionEvidence(**e)
