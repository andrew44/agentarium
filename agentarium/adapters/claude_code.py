"""Claude Code adapter: hook payloads + JSONL transcript -> engine evidence.

Translation only. Scoring, labelling and storage live in agentarium/engine.
"""
from __future__ import annotations

import json
import os
import re
from typing import Any, Dict, List, Optional, Tuple

from ..engine.evidence import (TOOL_CODE_EDIT, TOOL_OTHER, TOOL_READ, TOOL_SHELL, TOOL_SKILL, SessionEvidence, SkillUse,
                               ToolCall, TokenUsage, add_usage, prompt, tool_call)
from ..engine.trace import to_usage
from ..platform.adapter import PlatformAdapter, ToolOutput
from ..platform.capabilities import BILLING_ANTHROPIC_TOKENS, NATIVE, NONE, PARTIAL, Capability, support
from ..util import first, frontmatter_description, is_obj, walk_strings
from .fsutil import find_files, is_dir, is_file

Obj = Dict[str, Any]

EDIT_TOOLS = {'Edit', 'Write', 'MultiEdit', 'NotebookEdit'}
CMD_RE = re.compile(r'<command-name>\s*/?([^<\s]+)\s*</command-name>')
LISTING_RE = re.compile(r'^- ([A-Za-z0-9_.:-]+): (.{12,})$', re.M)


def _user_text(msg: Obj) -> str:
    content = msg.get('content') if is_obj(msg) else None
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return ' '.join(str(p.get('text') or '') for p in content if is_obj(p) and p.get('type') == 'text')
    return ''


def _home() -> str:
    return os.path.expanduser('~')


class ClaudeCodeAdapter(PlatformAdapter):
    name = 'claude-code'
    billing_model = BILLING_ANTHROPIC_TOKENS

    def __init__(self) -> None:
        super().__init__()
        self.capabilities = {
            Capability.HOOKS: support(NATIVE, 'UserPromptSubmit, Stop, SessionStart, SessionEnd, Pre/PostToolUse, SubagentStop, PreCompact, Notification'),
            Capability.SESSION_INFO: support(NATIVE, 'session_id in every hook payload'),
            Capability.TRANSCRIPT: support(NATIVE, 'transcript_path JSONL'),
            Capability.TOKEN_USAGE: support(NATIVE, 'usage on assistant messages in the transcript'),
            Capability.CACHE_INFO: support(NATIVE, 'cache_creation/cache_read_input_tokens'),
            Capability.SKILL_TRACKING: support(NATIVE, 'Skill tool calls and slash commands'),
            Capability.MODEL_SELECTION: support(PARTIAL, 'model visible in transcript and status line payload'),
            Capability.CONTEXT_INFO: support(PARTIAL, 'derivable from transcript usage'),
            Capability.CONTEXT_INJECTION: support(NATIVE, 'UserPromptSubmit / SessionStart stdout'),
            Capability.PROMPT_DECISION: support(NATIVE, 'UserPromptSubmit {"decision": "block"}'),
            Capability.TOOL_OUTPUT_INTERCEPTION: support(NATIVE, 'PostToolUse updatedToolOutput, built-in tools included; '
                                                         'only successful calls (a failed one goes to PostToolUseFailure, which can only add context)'),
            Capability.TOOL_EVENTS: support(NATIVE, 'not needed: the transcript has every tool call'),
            Capability.BILLING_INFO: support(PARTIAL, 'tokens only; prices come from a price table'),
            Capability.AVAILABLE_MODELS: support(NONE, ''),
        }

    def lifecycle(self, payload: Obj, mode: str) -> str:
        name = str(first(payload, ['hook_event_name', 'hookEventName'], ''))
        mapping = {'UserPromptSubmit': 'prompt', 'PreToolUse': 'tool_call', 'PostToolUse': 'tool_result',
                   'Stop': 'turn_end', 'SubagentStop': 'turn_end', 'SessionStart': 'session_start', 'SessionEnd': 'session_end'}
        return mapping.get(name) or super().lifecycle(payload, mode)

    def event(self, payload: Obj, mode: str) -> str:
        if mode in ('prompt', 'tool'):
            return mode
        return 'turn_end' if first(payload, ['hook_event_name', 'hookEventName'], '') == 'Stop' else 'session_end'

    # ---- transcript replay -------------------------------------------------------------
    def session_evidence(self, payload: Obj) -> Optional[SessionEvidence]:
        path = first(payload, ['transcript_path', 'transcriptPath'])
        if not (path and is_file(str(path))):
            return None
        ev = self.base_evidence(payload, 'finalize')
        ev.complete = True
        listed: Dict[str, str] = {}
        skill_names: List[str] = []
        usage: Dict[Any, Tuple[str, Obj]] = {}     # message id -> (model, last usage); streamed entries repeat ids
        parsed = False
        llm_count = 0
        with open(str(path), encoding='utf-8', errors='replace') as f:
            text = f.read()
        for line in text.split('\n'):
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if not is_obj(rec):
                continue
            parsed = True
            if 'skill' in line.lower():             # skill listings: "- name: description" lines
                for s in walk_strings(rec):
                    for m in LISTING_RE.finditer(s):
                        key = m.group(1).lower()
                        listed.setdefault(key, m.group(2).strip())
            kind = rec.get('type')
            msg = rec.get('message') if is_obj(rec.get('message')) else {}
            if kind == 'user' and not rec.get('isMeta'):
                txt = _user_text(msg)
                if txt:
                    m = CMD_RE.search(txt)             # slash-command skill, e.g. /grafana-triage
                    if m and m.group(1) not in skill_names:
                        skill_names.append(m.group(1))
                    llm_text = None
                    if llm_count < 5 and not txt.lstrip().startswith('<'):
                        llm_text = txt
                    elif llm_count < 5 and m:
                        llm_text = f'/{m.group(1)}'
                    if llm_text:
                        llm_count += 1
                    ev.prompts.append(prompt(txt, llm_text, bool(m)))
            elif kind == 'assistant':
                u = msg.get('usage')
                model = msg.get('model')
                if model and not str(model).startswith('<'):
                    ev.model = str(model)
                if is_obj(u):
                    key = msg.get('id') or rec.get('uuid') or len(usage)
                    usage[key] = (str(model or ev.model or ''), u)
            if kind == 'assistant' and isinstance(msg.get('content'), list):
                for part in msg['content']:
                    if is_obj(part) and part.get('type') == 'tool_use':
                        call = self.tool(part.get('name') or '', part.get('input') if is_obj(part.get('input')) else {})
                        ev.tool_calls.append(call)
                        if call.kind == TOOL_SKILL and call.skill and call.skill not in skill_names:
                            skill_names.append(call.skill)
        if not parsed:
            return None
        for sk in skill_names:
            bare = re.sub(r'^/+', '', sk)
            leaf = bare.split(':')[-1].lower()
            desc = self.skill_description(sk, ev.cwd) or listed.get(bare.lower()) or listed.get(leaf) or None
            ev.skills.append(SkillUse(sk, desc))
        ev.usage = TokenUsage()
        for model, u in usage.values():
            tu = to_usage(u)
            add_usage(ev.usage, tu)
            ev.usage_records.append((model, tu))
        return ev

    def tool(self, name: str, inp: Obj) -> ToolCall:
        if name == 'Skill':
            return tool_call(name, TOOL_SKILL, skill=str(inp.get('skill') or inp.get('name') or ''))
        if name in EDIT_TOOLS:
            return tool_call(name, TOOL_CODE_EDIT, path=str(inp.get('file_path') or inp.get('notebook_path') or ''))
        if name == 'Bash':
            return tool_call(name, TOOL_SHELL, command=str(inp.get('command') if inp.get('command') is not None else ''))
        if name == 'Read':
            return tool_call(name, TOOL_READ, path=str(inp.get('file_path') or ''),
                             ranged=inp.get('offset') is not None or inp.get('limit') is not None)
        return tool_call(name, TOOL_OTHER)

    def tool_call(self, payload: Obj) -> Optional[ToolCall]:
        name = first(payload, ['tool_name'], '')
        return self.tool(str(name), payload.get('tool_input') if is_obj(payload.get('tool_input')) else {}) if name else None

    def shell_result_limit(self) -> int:
        """Claude Code middle-truncates Bash output past BASH_MAX_OUTPUT_LENGTH characters, 30,000 by default."""
        try:
            v = float(os.environ.get('BASH_MAX_OUTPUT_LENGTH', ''))
        except ValueError:
            v = 0
        return int(v) if v > 0 and v != float('inf') else 30_000

    def tool_output(self, payload: Obj) -> Optional[ToolOutput]:
        """Bash's result: {stdout, stderr, interrupted, isImage}. A failed call's tool_response is a string."""
        r = payload.get('tool_response')
        if not is_obj(r) or r.get('isImage') is True or not isinstance(r.get('stdout'), str):
            return None
        return {'stdout': r['stdout'], 'stderr': r['stderr'] if isinstance(r.get('stderr'), str) else ''}

    # ---- hook output ---------------------------------------------------------------------
    def deny_tool(self, reason: str) -> Obj:
        return {'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny', 'permissionDecisionReason': reason}}

    def ask_tool(self, reason: str) -> Obj:
        return {'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'ask', 'permissionDecisionReason': reason}}

    def block_prompt(self, reason: str) -> Obj:
        return {'decision': 'block', 'reason': reason}

    def notify(self, message: str) -> Obj:
        return {'systemMessage': message}

    def interrupt(self, reason: str) -> Obj:
        return {'continue': False, 'stopReason': reason, 'systemMessage': reason}

    def add_context(self, text: str) -> Obj:
        return {'hookSpecificOutput': {'hookEventName': 'UserPromptSubmit', 'additionalContext': text}}

    def replace_output(self, payload: Obj, out: ToolOutput) -> Optional[Obj]:
        """The replacement must match the tool's own output shape or Claude Code ignores it, so every
        other field of the original result is kept as it was."""
        r = payload.get('tool_response')
        if not is_obj(r):
            return None
        return {'hookSpecificOutput': {'hookEventName': 'PostToolUse',
                                       'updatedToolOutput': {**r, 'stdout': out['stdout'], 'stderr': out['stderr']}}}

    # ---- skills on disk ----------------------------------------------------------------
    def skill_roots(self, cwd: Optional[str]) -> List[str]:
        return ([os.path.join(cwd, '.claude')] if cwd else []) + [os.path.join(_home(), '.claude')]

    def skill_description(self, name: str, cwd: Optional[str]) -> Optional[str]:
        n = re.sub(r'^/+', '', name.strip())
        i = n.rfind(':')
        plugin = n[:i] if i >= 0 else ''
        leaf = n[i + 1:] if i >= 0 else n
        for r in self.skill_roots(cwd):
            for p in (os.path.join(r, 'skills', leaf, 'SKILL.md'), os.path.join(r, 'commands', f'{leaf}.md')):
                if is_file(p):
                    d = frontmatter_description(p)
                    if d:
                        return d
        base = os.path.join(_home(), '.claude', 'plugins')
        if is_dir(base):
            hits = find_files(base, lambda rel: rel.endswith(f'skills/{leaf}/SKILL.md'), 20) + \
                find_files(base, lambda rel: rel.endswith(f'commands/{leaf}.md'), 20)
            if plugin:
                hits.sort(key=lambda p: plugin not in p)    # prefer the matching plugin
            for p in hits:
                d = frontmatter_description(p)
                if d:
                    return d
        return None
