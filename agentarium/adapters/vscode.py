"""VS Code adapter: GitHub Copilot's agent mode in VS Code (agent hooks, preview).

Translation only. Scoring, labelling and storage live in agentarium/engine.

VS Code runs hooks from `.github/hooks/*.json` in the workspace, with Claude Code's event names and
payload shape rather than Copilot CLI's:
  SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PreCompact, SubagentStart, SubagentStop, Stop
  every payload: timestamp, cwd, sessionId, hookEventName, transcript_path
  UserPromptSubmit: prompt   PreToolUse: tool_name, tool_input   PostToolUse: + tool_response
Output is Claude Code's too: hookSpecificOutput.permissionDecision (allow, deny, ask),
additionalContext, and {"continue": false, "stopReason"} to stop.

The tools are Copilot's (read_file, replace_string_in_file, run_in_terminal ...) and so is the bill:
premium requests against the same monthly allowance as Copilot CLI. No payload carries tokens, and
transcript_path points at VS Code's own chat log, which is undocumented, so it is not parsed:
sessions are rebuilt from the prompt and tool events, as for Copilot CLI.
"""
from __future__ import annotations

import os
from typing import Any, Dict, List, Optional

from ..engine.evidence import TOOL_CODE_EDIT, ToolCall, tool_call
from ..platform.adapter import ToolOutput
from ..platform.capabilities import NATIVE, NONE, PARTIAL, Capability, support
from ..util import as_dict, first, is_obj
from .copilot import CopilotAdapter, is_fusion

Obj = Dict[str, Any]

# VS Code's own edit tools the Copilot CLI list doesn't have
NOTEBOOK_TOOLS = {'edit_notebook_file', 'editnotebook'}
MODEL_KEYS = ['model', 'modelId', 'model_id']


class VSCodeAdapter(CopilotAdapter):
    name = 'vscode'

    def __init__(self) -> None:
        super().__init__()
        self.capabilities = {
            Capability.HOOKS: support(NATIVE, 'SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PreCompact, SubagentStart, SubagentStop, Stop (preview)'),
            Capability.SESSION_INFO: support(NATIVE, 'sessionId in every hook payload'),
            Capability.TOOL_EVENTS: support(NATIVE, 'PreToolUse / PostToolUse: tool_name + tool_input'),
            Capability.SKILL_TRACKING: support(PARTIAL, 'only if skill use surfaces as a tool call'),
            Capability.TRANSCRIPT: support(NONE, "transcript_path is VS Code's own chat log; format undocumented, not parsed"),
            Capability.TOKEN_USAGE: support(NONE, 'not exposed to hooks'),
            Capability.CACHE_INFO: support(NONE, 'not exposed to hooks'),
            Capability.BILLING_INFO: support(NONE, 'premium requests; not exposed to hooks'),
            Capability.MODEL_SELECTION: support(PARTIAL, 'only when a payload carries a model; otherwise the default multiplier'),
            Capability.CONTEXT_INFO: support(NONE, ''),
            Capability.CONTEXT_INJECTION: support(PARTIAL, 'hookSpecificOutput.additionalContext (preview)'),
            Capability.PROMPT_DECISION: support(PARTIAL, '{"continue": false} on UserPromptSubmit stops the prompt (preview)'),
            Capability.TOOL_OUTPUT_INTERCEPTION: support(PARTIAL, 'PostToolUse sees results, cannot rewrite them; PreToolUse can deny or ask'),
            Capability.AVAILABLE_MODELS: support(NONE, ''),
        }

    def lifecycle(self, payload: Obj, mode: str) -> str:
        name = str(first(payload, ['hookEventName', 'hook_event_name'], ''))
        mapping = {'UserPromptSubmit': 'prompt', 'PreToolUse': 'tool_call', 'PostToolUse': 'tool_result',
                   'Stop': 'turn_end', 'SubagentStop': 'turn_end', 'SessionStart': 'session_start'}
        return mapping.get(name) or super().lifecycle(payload, mode)

    def event(self, payload: Obj, mode: str) -> str:
        if mode in ('prompt', 'tool'):
            return mode
        return 'turn_end' if first(payload, ['hookEventName', 'hook_event_name'], '') == 'Stop' else 'session_end'

    def tool_call(self, payload: Obj) -> Optional[ToolCall]:
        name = str(first(payload, ['tool_name', 'toolName'], '') or '')
        if name.strip().lower() in NOTEBOOK_TOOLS:
            args = as_dict(first(payload, ['tool_input', 'toolInput', 'toolArgs'], {}))
            return tool_call(name, TOOL_CODE_EDIT, path=str(first(args, ['filePath', 'file_path', 'path'], '') or ''))
        return super().tool_call(payload)

    def tool_ok(self, payload: Obj) -> Optional[bool]:
        """PostToolUse: Copilot's resultType when present, else Claude Code's success / is_error."""
        copilot = super().tool_ok(payload)
        if copilot is not None:
            return copilot
        r = first(payload, ['tool_response', 'toolResponse'])
        if is_obj(r) and isinstance(r.get('success'), bool):
            return r['success']
        if is_obj(r) and (r.get('is_error') is True or r.get('isError') is True):
            return False
        return None

    def session_model(self, payload: Obj) -> Optional[str]:
        """Only what the payload says: VS Code keeps no session state where a hook could read the model."""
        for k in MODEL_KEYS:
            v = payload.get(k)
            if isinstance(v, str) and v.strip() and len(v) < 100:
                return v.strip()
            if is_obj(v) and isinstance(v.get('id'), str):
                return v['id']
        return None

    def session_route(self, payload: Obj) -> Dict[str, Optional[str]]:
        """Fusion named in the payload is all VS Code shows: the routed model isn't there to read."""
        model = self.session_model(payload)
        return {'model': model, 'router': model if is_fusion(model) else None}

    # ---- hook output: Claude Code's shapes -------------------------------------------------
    def deny_tool(self, reason: str) -> Obj:
        return {'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny', 'permissionDecisionReason': reason}}

    def ask_tool(self, reason: str) -> Obj:
        return {'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'ask', 'permissionDecisionReason': reason}}

    def block_prompt(self, reason: str) -> Obj:
        return {'continue': False, 'stopReason': reason, 'systemMessage': reason}

    def notify(self, message: str) -> Obj:
        return {'systemMessage': message}

    def interrupt(self, reason: str) -> Obj:
        return {'continue': False, 'stopReason': reason, 'systemMessage': reason}

    def add_context(self, text: str) -> Obj:
        return {'hookSpecificOutput': {'hookEventName': 'UserPromptSubmit', 'additionalContext': text}}

    def replace_output(self, payload: Obj, out: ToolOutput) -> Optional[Obj]:
        """VS Code's hooks page documents only additionalContext for PostToolUse, not Copilot CLI's modifiedResult."""
        return None

    def skill_roots(self, cwd: Optional[str]) -> List[str]:
        home = os.path.expanduser('~')
        return ([os.path.join(cwd, '.github'), os.path.join(cwd, '.claude')] if cwd else []) + \
            [os.path.join(home, '.copilot'), os.path.join(home, '.claude')]
