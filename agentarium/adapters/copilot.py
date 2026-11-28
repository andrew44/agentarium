"""GitHub Copilot adapter (Copilot CLI / cloud agent hooks; VS Code-compatible payloads too).
The GitHub Copilot app (desktop, technical preview) is built on Copilot CLI and installs the same
plugin, so its hooks arrive here too, under the `copilot` source.

Translation only. Scoring, labelling and storage live in agentarium/engine.

What Copilot gives hooks (docs.github.com, CLI hooks reference):
  userPromptSubmitted  sessionId, timestamp, cwd, prompt
  postToolUse          sessionId, timestamp, cwd, toolName, toolArgs, toolResult
  sessionEnd           sessionId, timestamp, cwd, reason
  (PascalCase event names deliver snake_case: session_id, tool_name, tool_input ...)
No hook payload carries token usage, model or premium-request counts, and the transcript format is
undocumented, so the engine classifies Copilot sessions from prompt and tool events and records
usage as unavailable. The model is read, best effort, from Copilot's own session state
(session_model) so each prompt can be counted at its model's multiplier. Copilot bills premium
requests, not tokens: no money or token figure is invented for it.

Copilot Fusion is a router, not a model: picked in the model picker, it sends each task to a model
of its choosing and bills that model at its own rate. When the selection is Fusion, session_route
reports the model it routed to most recently (the newest model id written after the selection) as
the model, and the Fusion selection as the router.
"""
from __future__ import annotations

import json
import os
import re
from typing import Any, Dict, List, Optional

from ..engine.evidence import TOOL_CODE_EDIT, TOOL_OTHER, TOOL_READ, TOOL_SHELL, TOOL_SKILL, ToolCall, tool_call
from ..platform.adapter import PlatformAdapter, ToolOutput
from ..platform.capabilities import BILLING_COPILOT_PREMIUM_REQUESTS, NATIVE, NONE, PARTIAL, Capability, support
from ..util import as_dict, first, frontmatter_description, is_obj
from .fsutil import is_file

Obj = Dict[str, Any]

EDIT_TOOLS = {'edit', 'create', 'write', 'str_replace', 'apply_patch', 'multi_edit', 'edit_file', 'create_file',
              'replace_string_in_file', 'insert_edit_into_file', 'multi_replace_string_in_file', 'editfiles', 'createfile'}
SHELL_TOOLS = {'bash', 'shell', 'powershell', 'run_in_terminal', 'runinterminal', 'terminal'}
SKILL_TOOLS = {'skill', 'use_skill'}
READ_TOOLS = {'view', 'read', 'read_file', 'readfile'}
RANGE_KEYS = ['view_range', 'startLine', 'start_line', 'offset', 'limit', 'endLine', 'end_line']
# Copilot's events.jsonl is undocumented: these are the keys a model id has been seen under.
# The first three are what the user picked; a bare `model` is what a request actually ran on.
PICK_KEYS = ['newModel', 'selectedModel', 'currentModel']
MODEL_KEYS = PICK_KEYS + ['model']
STATE_TAIL = 256 * 1024


def copilot_home() -> str:
    """Copilot CLI's home: AGENTARIUM_COPILOT_HOME, COPILOT_HOME, else ~/.copilot."""
    return os.environ.get('AGENTARIUM_COPILOT_HOME') or os.environ.get('COPILOT_HOME') or os.path.join(os.path.expanduser('~'), '.copilot')


def is_fusion(model_id: Optional[str]) -> bool:
    """Copilot Fusion's selection (e.g. "copilot-fusion", "fusion-high"): a router, not a model."""
    return bool(re.search(r'fusion', str(model_id or ''), re.I))


def _model_in(ev: Any, keys: List[str] = MODEL_KEYS) -> Optional[str]:
    """A model id in one parsed event: at the top level or under `data`."""
    for o in (ev, ev.get('data') if is_obj(ev) else None):
        if not is_obj(o):
            continue
        for k in keys:
            v = o.get(k)
            if isinstance(v, str) and v.strip() and len(v) < 100:
                return v.strip()
            if is_obj(v) and isinstance(v.get('id'), str):
                return v['id']
    return None


def _tail(path: str, size: int) -> str:
    with open(path, 'rb') as f:
        end = os.fstat(f.fileno()).st_size
        f.seek(max(0, end - size))
        return f.read().decode('utf-8', errors='replace')


class CopilotAdapter(PlatformAdapter):
    name = 'copilot'
    billing_model = BILLING_COPILOT_PREMIUM_REQUESTS

    def __init__(self) -> None:
        super().__init__()
        self.capabilities = {
            Capability.HOOKS: support(NATIVE, 'userPromptSubmitted, preToolUse, postToolUse, sessionStart, sessionEnd'),
            Capability.SESSION_INFO: support(NATIVE, 'sessionId / session_id in every hook payload'),
            Capability.TOOL_EVENTS: support(NATIVE, 'postToolUse: toolName + toolArgs'),
            Capability.SKILL_TRACKING: support(PARTIAL, 'only if skill use surfaces as a tool call'),
            Capability.TRANSCRIPT: support(NONE, 'sessionEnd has no transcript; format undocumented'),
            Capability.TOKEN_USAGE: support(NONE, 'not exposed to hooks'),
            Capability.CACHE_INFO: support(NONE, 'not exposed to hooks'),
            Capability.BILLING_INFO: support(NONE, 'premium requests; not exposed to hooks'),
            Capability.MODEL_SELECTION: support(PARTIAL, 'no model in hook payloads; read best effort from session-state events.jsonl or config.json'),
            Capability.CONTEXT_INFO: support(NONE, ''),
            Capability.CONTEXT_INJECTION: support(NONE, 'userPromptSubmitted output is ignored'),
            Capability.PROMPT_DECISION: support(NONE, 'userPromptSubmitted output is ignored, so a prompt cannot be paused'),
            Capability.TOOL_OUTPUT_INTERCEPTION: support(PARTIAL, 'postToolUse modifiedResult replaces a successful result '
                                                          '(documented for command hooks, not yet confirmed on a real install); preToolUse can deny a call'),
            Capability.AVAILABLE_MODELS: support(NONE, ''),
        }

    def tool_call(self, payload: Obj) -> Optional[ToolCall]:
        name = str(first(payload, ['toolName', 'tool_name'], '') or '')
        if not name:
            return None
        args = as_dict(first(payload, ['toolArgs', 'tool_input', 'toolInput'], {}))
        key = name.strip().lower().split('.')[-1].split('/')[-1]
        if key in SKILL_TOOLS:
            return tool_call(name, TOOL_SKILL, skill=str(args.get('skill') or args.get('name') or ''))
        if key == 'str_replace_editor':
            sub = str(args.get('command') or '').lower()
            return self.read(name, args) if sub == 'view' else self.edit(name, args)
        if key in READ_TOOLS:
            return self.read(name, args)
        if key in EDIT_TOOLS:
            return self.edit(name, args)
        if key in SHELL_TOOLS:
            return tool_call(name, TOOL_SHELL, command=str(args.get('command') or args.get('cmd') or ''))
        return tool_call(name, TOOL_OTHER)

    @staticmethod
    def edit(name: str, args: Obj) -> ToolCall:
        return tool_call(name, TOOL_CODE_EDIT, path=str(first(args, ['path', 'file_path', 'filePath'], '') or ''))

    @staticmethod
    def read(name: str, args: Obj) -> ToolCall:
        path = str(first(args, ['path', 'file_path', 'filePath'], '') or '')
        ranged = any(args.get(k) is not None for k in RANGE_KEYS)
        return tool_call(name, TOOL_READ, path=path, ranged=ranged)

    def lifecycle(self, payload: Obj, mode: str) -> str:
        name = str(first(payload, ['hookEventName', 'hook_event_name'], '')).lower()
        mapping = {'userpromptsubmitted': 'prompt', 'userpromptsubmit': 'prompt', 'pretooluse': 'tool_call',
                   'posttooluse': 'tool_result', 'sessionstart': 'session_start', 'sessionend': 'session_end', 'stop': 'turn_end'}
        if name in mapping:
            return mapping[name]
        if mode == 'tool':
            return 'tool_result'                     # till tool runs on postToolUse
        return super().lifecycle(payload, mode)

    def tool_ok(self, payload: Obj) -> Optional[bool]:
        """postToolUse: did the call succeed? (toolResult.resultType 'success'); None when not reported."""
        r = first(payload, ['toolResult', 'tool_result', 'tool_response'])
        t = str(r.get('resultType', r.get('result_type')) or '') if is_obj(r) else ''
        return t.lower() == 'success' if t else None

    def deny_tool(self, reason: str) -> Obj:
        return {'permissionDecision': 'deny', 'permissionDecisionReason': reason}   # preToolUse

    def tool_output(self, payload: Obj) -> Optional[ToolOutput]:
        """postToolUse: toolResult.textResultForLlm, one stream. Only a successful result can be replaced."""
        r = first(payload, ['toolResult', 'tool_result'])
        if not is_obj(r):
            return None
        rtype = str(r.get('resultType', r.get('result_type')) or 'success').lower()
        text = r.get('textResultForLlm', r.get('text_result_for_llm'))
        return {'stdout': text, 'stderr': ''} if rtype == 'success' and isinstance(text, str) else None

    def replace_output(self, payload: Obj, out: ToolOutput) -> Optional[Obj]:
        """postToolUse `modifiedResult`: it must say `resultType: "success"`, or Copilot treats it as a failure."""
        r = payload.get('toolResult') if is_obj(payload.get('toolResult')) else {}
        text = f'{out["stdout"]}\n{out["stderr"]}' if out['stderr'] else out['stdout']
        return {'modifiedResult': {**r, 'resultType': 'success', 'textResultForLlm': text}}

    def session_model(self, payload: Obj) -> Optional[str]:
        """The session's model: what session_route says it ran on."""
        return self.session_route(payload)['model']

    def session_route(self, payload: Obj) -> Dict[str, Optional[str]]:
        """The model and, under Copilot Fusion, the router that chose it. Read from a model field in the
        payload, else the newest ones in ~/.copilot/session-state/<sessionId>/events.jsonl, else "model"
        in ~/.copilot/config.json. Newest first: a model a request ran on is kept until the user's pick
        that came before it is found; if that pick is Fusion, Fusion is the router. With Fusion picked
        and nothing routed yet, the model is the Fusion id itself. Only model ids are read. Never raises."""
        ran: Optional[str] = None

        def settle(pick: str) -> Dict[str, Optional[str]]:
            return {'model': ran or pick, 'router': pick if is_fusion(pick) else None}

        direct = _model_in(payload)
        if direct and not is_fusion(direct):
            return {'model': direct, 'router': None}
        if direct:
            return self._routed(payload, direct)
        sid = str(first(payload, ['sessionId', 'session_id'], '') or '')
        if re.fullmatch(r'[\w.-]+', sid):
            try:
                lines = re.split(r'\r?\n', _tail(os.path.join(copilot_home(), 'session-state', sid, 'events.jsonl'), STATE_TAIL))
                for line in reversed(lines):
                    if not re.search(r'model', line, re.I):
                        continue
                    try:
                        ev = json.loads(line)
                    except ValueError:
                        continue
                    pick = _model_in(ev, PICK_KEYS)
                    if pick:
                        return settle(pick)
                    m = _model_in(ev)
                    if m and is_fusion(m):
                        return settle(m)
                    if m and not ran:
                        ran = m
            except OSError:
                pass   # no session state for this session
        try:
            with open(os.path.join(copilot_home(), 'config.json'), encoding='utf-8') as f:
                cfg = _model_in(json.load(f))
            if cfg:
                return settle(cfg)
        except (OSError, ValueError):
            pass   # no config
        return {'model': ran, 'router': None}

    def _routed(self, payload: Obj, fusion: str) -> Dict[str, Optional[str]]:
        """The payload names Fusion: the model is the newest one the session state says ran."""
        model = self.session_route({k: v for k, v in payload.items() if k not in MODEL_KEYS})['model']
        return {'model': model if model and not is_fusion(model) else fusion, 'router': fusion}

    def skill_roots(self, cwd: Optional[str]) -> List[str]:
        return ([os.path.join(cwd, '.github'), os.path.join(cwd, '.claude')] if cwd else []) + [os.path.join(os.path.expanduser('~'), '.copilot')]

    def skill_description(self, name: str, cwd: Optional[str]) -> Optional[str]:
        leaf = re.sub(r'^/+', '', name.strip()).split(':')[-1]
        for r in self.skill_roots(cwd):
            for p in (os.path.join(r, 'skills', leaf, 'SKILL.md'), os.path.join(r, 'prompts', f'{leaf}.prompt.md')):
                if is_file(p):
                    d = frontmatter_description(p)
                    if d:
                        return d
        return None
