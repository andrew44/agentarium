/**
 * Claude Code adapter: hook payloads + JSONL transcript -> engine evidence.
 *
 * Translation only. Scoring, labelling and storage live in agentarium/engine.
 */
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'

import type { HookEvent } from '../core/types.ts'
import {
  addUsage, prompt, TOOL_CODE_EDIT, TOOL_OTHER, TOOL_READ, TOOL_SHELL, TOOL_SKILL, toolCall, tokenUsage,
  type SessionEvidence, type ToolCall, type ToolKind, type TokenUsage,
} from '../engine/evidence.ts'
import { linesWithoutToolResults } from '../engine/transcripts.ts'
import { PlatformAdapter, type LifecycleEvent, type ToolOutput } from '../platform/adapter.ts'
import { BILLING_ANTHROPIC_TOKENS, Capability, NATIVE, NONE, PARTIAL, support } from '../platform/capabilities.ts'
import { first, frontmatterDescription, int, isObj, walkStrings, type Obj } from '../util.ts'
import { folders, isFile } from './fsutil.ts'

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const TOOL_NAMES: Partial<Record<ToolKind, string[]>> = { [TOOL_READ]: ['Read'], [TOOL_SHELL]: ['Bash'], [TOOL_CODE_EDIT]: [...EDIT_TOOLS],
  [TOOL_SKILL]: ['Skill'] }
// Events where hookSpecificOutput.additionalContext reaches the model.
const CONTEXT_EVENTS: Partial<Record<HookEvent, string>> = { prompt: 'UserPromptSubmit', session_start: 'SessionStart',
  tool_call: 'PreToolUse', tool_result: 'PostToolUse' }
const CMD_RE = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/
const LISTING_RE = /^- ([A-Za-z0-9_.:-]+): (.{12,})$/gm
const SKILL_RE = /skill/i

const pluginIndexes = new Map<string, Map<string, string[]>>()

/** Each skills/<name>/SKILL.md and commands/<name>.md of the installed plugins, by name. One search of
 *  ~/.claude/plugins/cache per process, however many names are looked up: it once searched every file under
 *  ~/.claude/plugins, marketplace clones included, twice per name at every turn end. */
function pluginIndex(cache: string): Map<string, string[]> {
  let index = pluginIndexes.get(cache)
  if (index) return index
  index = new Map()
  const add = (name: string, file: string) => index!.set(name, [...(index!.get(name) ?? []), file])
  // cache/<marketplace>/<plugin>/<version>/skills/<name>: six folders down, and a level spare
  for (const [dir, entries] of folders(cache, 7)) {
    if (basename(dirname(dir)) === 'skills' && entries.some((e) => e.isFile() && e.name === 'SKILL.md')) add(basename(dir), join(dir, 'SKILL.md'))
    if (basename(dir) === 'commands') for (const e of entries) if (e.isFile() && e.name.endsWith('.md')) add(e.name.slice(0, -3), join(dir, e.name))
  }
  pluginIndexes.set(cache, index)
  return index
}

function userText(msg: Obj): string {
  const content = msg?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.filter((p) => isObj(p) && p.type === 'text').map((p) => p.text ?? '').join(' ')
  }
  return ''
}

function toUsage(u: Obj): TokenUsage {
  const cc = isObj(u.cache_creation) ? u.cache_creation : {}
  return tokenUsage({
    inputTokens: int(u.input_tokens),
    outputTokens: int(u.output_tokens),
    cacheCreationTokens: int(u.cache_creation_input_tokens),
    cacheReadTokens: int(u.cache_read_input_tokens),
    cacheCreation1hTokens: int(cc.ephemeral_1h_input_tokens),
    fast: u.speed === 'fast',
  })
}

export class ClaudeCodeAdapter extends PlatformAdapter {
  override name = 'claude-code'
  override billingModel = BILLING_ANTHROPIC_TOKENS
  override capabilities = {
    [Capability.HOOKS]: support(NATIVE, 'UserPromptSubmit, Stop, SessionStart, SessionEnd, Pre/PostToolUse, SubagentStop, PreCompact, Notification'),
    [Capability.SESSION_INFO]: support(NATIVE, 'session_id in every hook payload'),
    [Capability.TRANSCRIPT]: support(NATIVE, 'transcript_path JSONL'),
    [Capability.TOKEN_USAGE]: support(NATIVE, 'usage on assistant messages in the transcript'),
    [Capability.CACHE_INFO]: support(NATIVE, 'cache_creation/cache_read_input_tokens'),
    [Capability.SKILL_TRACKING]: support(NATIVE, 'Skill tool calls and slash commands'),
    [Capability.MODEL_SELECTION]: support(PARTIAL, 'model visible in transcript and status line payload'),
    [Capability.CONTEXT_INFO]: support(PARTIAL, 'derivable from transcript usage'),
    [Capability.CONTEXT_INJECTION]: support(NATIVE, 'UserPromptSubmit / SessionStart stdout'),
    [Capability.PROMPT_DECISION]: support(NATIVE, 'UserPromptSubmit {"decision": "block"}'),
    [Capability.TOOL_OUTPUT_INTERCEPTION]: support(NATIVE, 'PostToolUse updatedToolOutput, built-in tools included; ' +
      'only successful calls (a failed one goes to PostToolUseFailure, which can only add context)'),
    [Capability.TOOL_EVENTS]: support(NATIVE, 'not needed: the transcript has every tool call'),
    [Capability.BILLING_INFO]: support(PARTIAL, 'tokens only; prices come from a price table'),
    [Capability.AVAILABLE_MODELS]: support(NONE, ''),
  }
  override nativeEvents: Partial<Record<HookEvent, string>> = {
    session_start: 'SessionStart', prompt: 'UserPromptSubmit', tool_call: 'PreToolUse', tool_result: 'PostToolUse',
    subagent_end: 'SubagentStop', compact: 'PreCompact', notification: 'Notification', turn_end: 'Stop', session_end: 'SessionEnd',
  }

  override toolNames(kind: ToolKind): string[] {
    return TOOL_NAMES[kind] ?? []
  }

  override lifecycle(payload: Obj, mode: string): LifecycleEvent {
    const name = String(first(payload, ['hook_event_name', 'hookEventName'], ''))
    const map: Record<string, LifecycleEvent> = { UserPromptSubmit: 'prompt', PreToolUse: 'tool_call', PostToolUse: 'tool_result',
      Stop: 'turn_end', SubagentStop: 'turn_end', SessionStart: 'session_start', SessionEnd: 'session_end' }
    return map[name] ?? super.lifecycle(payload, mode)
  }

  override event(payload: Obj, mode: string): string {
    if (mode === 'prompt' || mode === 'tool') return mode
    const name = first(payload, ['hook_event_name', 'hookEventName'], '')
    return name === 'Stop' ? 'turn_end' : 'session_end'
  }

  // ---- transcript replay -------------------------------------------------------------
  override sessionEvidence(payload: Obj): SessionEvidence | null {
    const path = first(payload, ['transcript_path', 'transcriptPath'])
    if (!(path && isFile(String(path)))) return null
    const ev = this.baseEvidence(payload, 'finalize')
    ev.complete = true
    const listed = new Map<string, string>()
    const skillNames: string[] = []
    const usage = new Map<unknown, [string, Obj]>()   // message id -> (model, last usage); streamed entries repeat ids
    let parsed = false
    let llmCount = 0
    for (const line of linesWithoutToolResults(String(path))) {
      let rec: unknown
      try {
        rec = JSON.parse(line)
      } catch {
        continue
      }
      if (!isObj(rec)) continue
      parsed = true
      if (SKILL_RE.test(line)) {                         // skill listings: "- name: description" lines
        for (const s of walkStrings(rec)) {
          for (const m of s.matchAll(LISTING_RE)) {
            const key = m[1].toLowerCase()
            if (!listed.has(key)) listed.set(key, m[2].trim())
          }
        }
      }
      const kind = rec.type
      const msg: Obj = isObj(rec.message) ? rec.message : {}
      if (kind === 'user' && !rec.isMeta) {
        const txt = userText(msg)
        if (txt) {
          const m = CMD_RE.exec(txt)                     // slash-command skill, e.g. /grafana-triage
          if (m && !skillNames.includes(m[1])) skillNames.push(m[1])
          let llmText: string | null = null
          if (llmCount < 5 && !txt.trimStart().startsWith('<')) llmText = txt
          else if (llmCount < 5 && m) llmText = `/${m[1]}`
          if (llmText) llmCount++
          ev.prompts.push(prompt(txt, llmText, Boolean(m)))
        }
      } else if (kind === 'assistant') {
        const u = msg.usage
        const model = msg.model
        if (model && !String(model).startsWith('<')) ev.model = String(model)
        if (isObj(u)) {
          const key = msg.id || rec.uuid || usage.size
          usage.set(key, [String(model || ev.model || ''), u])
        }
      }
      if (kind === 'assistant' && Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (isObj(part) && part.type === 'tool_use') {
            const call = this.tool(part.name ?? '', isObj(part.input) ? part.input : {})
            ev.toolCalls.push(call)
            if (call.kind === TOOL_SKILL && call.skill && !skillNames.includes(call.skill)) skillNames.push(call.skill)
          }
        }
      }
    }
    if (!parsed) return null
    for (const sk of skillNames) {
      const bare = sk.replace(/^\/+/, '')
      const leaf = bare.split(':').at(-1)!.toLowerCase()
      // the transcript's own listing first: it costs nothing, where the files may mean a search
      const desc = listed.get(bare.toLowerCase()) || listed.get(leaf) || this.skillDescription(sk, ev.cwd) || null
      ev.skills.push({ name: sk, description: desc })
    }
    ev.usage = tokenUsage()
    for (const [model, u] of usage.values()) {
      const tu = toUsage(u)
      addUsage(ev.usage, tu)
      ev.usageRecords.push([model, tu])
    }
    return ev
  }

  tool(name: string, inp: Obj): ToolCall {
    if (name === 'Skill') return toolCall(name, TOOL_SKILL, { skill: String(inp.skill || inp.name || '') })
    if (EDIT_TOOLS.has(name)) return toolCall(name, TOOL_CODE_EDIT, { path: String(inp.file_path || inp.notebook_path || '') })
    if (name === 'Bash') return toolCall(name, TOOL_SHELL, { command: String(inp.command ?? '') })
    if (name === 'Read') {
      return toolCall(name, TOOL_READ, { path: String(inp.file_path || ''),
        ranged: (inp.offset !== undefined && inp.offset !== null) || (inp.limit !== undefined && inp.limit !== null) })
    }
    return toolCall(name, TOOL_OTHER)
  }

  override toolCall(payload: Obj): ToolCall | null {
    const name = first(payload, ['tool_name'], '')
    return name ? this.tool(String(name), isObj(payload.tool_input) ? payload.tool_input : {}) : null
  }

  /** Claude Code middle-truncates Bash output past BASH_MAX_OUTPUT_LENGTH characters, 30,000 by default. */
  override shellResultLimit(): number {
    const v = Number(process.env.BASH_MAX_OUTPUT_LENGTH)
    return Number.isFinite(v) && v > 0 ? v : 30_000
  }

  /** Bash's result: { stdout, stderr, interrupted, isImage }. A failed call's tool_response is a string. */
  override toolOutput(payload: Obj): ToolOutput | null {
    const r = payload.tool_response
    if (!isObj(r) || r.isImage === true || typeof r.stdout !== 'string') return null
    return { stdout: r.stdout, stderr: typeof r.stderr === 'string' ? r.stderr : '' }
  }

  // ---- hook output ---------------------------------------------------------------------
  override denyTool(reason: string): Obj {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
  }

  override askTool(reason: string): Obj {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } }
  }

  override blockPrompt(reason: string): Obj {
    return { decision: 'block', reason }
  }

  override notify(message: string): Obj {
    return { systemMessage: message }
  }

  override interrupt(reason: string): Obj {
    return { continue: false, stopReason: reason, systemMessage: reason }
  }

  override addContext(text: string, event: HookEvent = 'prompt'): Obj | null {
    const name = CONTEXT_EVENTS[event]
    return name ? { hookSpecificOutput: { hookEventName: name, additionalContext: text } } : null
  }

  /** OSC 9 (iTerm2, Windows Terminal, kitty, WezTerm, Ghostty) and OSC 777 (rxvt, foot), passed to the terminal. */
  override terminalNotice(text: string): Obj {
    const clean = text.replace(/[\u0000-\u001f\u007f]/g, ' ')
    return { terminalSequence: `\u001b]9;${clean}\u0007\u001b]777;notify;agentarium;${clean.replaceAll(';', ',')}\u0007` }
  }

  /** The replacement must match the tool's own output shape or Claude Code ignores it, so every other field
   *  of the original result is kept as it was. */
  override replaceOutput(payload: Obj, out: ToolOutput): Obj | null {
    const r = payload.tool_response
    if (!isObj(r)) return null
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...r, stdout: out.stdout, stderr: out.stderr } } }
  }

  // ---- skills on disk ----------------------------------------------------------------
  override skillRoots(cwd: string | null): string[] {
    return [...(cwd ? [join(cwd, '.claude')] : []), join(homedir(), '.claude')]
  }

  override skillDescription(name: string, cwd: string | null): string | null {
    const n = name.trim().replace(/^\/+/, '')
    const i = n.lastIndexOf(':')
    const plugin = i >= 0 ? n.slice(0, i) : ''
    const leaf = i >= 0 ? n.slice(i + 1) : n
    for (const r of this.skillRoots(cwd)) {
      for (const p of [join(r, 'skills', leaf, 'SKILL.md'), join(r, 'commands', `${leaf}.md`)]) {
        if (isFile(p)) {
          const d = frontmatterDescription(p)
          if (d) return d
        }
      }
    }
    const hits = [...(pluginIndex(join(homedir(), '.claude', 'plugins', 'cache')).get(leaf) ?? [])]
    const mine = (p: string) => p.includes(`${sep}${plugin}${sep}`)
    if (plugin) hits.sort((a, b) => Number(!mine(a)) - Number(!mine(b)))   // prefer the named plugin's own
    for (const p of hits) {
      const d = frontmatterDescription(p)
      if (d) return d
    }
    return null
  }
}
