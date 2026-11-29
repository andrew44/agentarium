/**
 * From a platform's hook payload to a HookInput, and from decisions back to the platform's output.
 *
 *   hookInput()   the payload, translated by the adapter into the shared HookInput
 *   render()      every decision a hook run made, as one output the platform understands
 *
 * render() follows one rule per event, so several mods can answer the same event without stepping
 * on each other:
 *   - the strongest control decision wins: interrupt, then block, then deny, then ask. Messages of
 *     the winning kind are joined; weaker control decisions are dropped (a denied call needs no confirm).
 *   - on a prompt, a block (or interrupt) decides alone: the prompt is paused, nothing else is said.
 *   - everything else is kept: notices joined into one message, notes for the model into one block.
 *   - only the first `replace` of a tool's result is used.
 * A decision the platform can't express falls back to the nearest one it can (PolicyEngine.enforce):
 * a missing feature never makes a guard stricter.
 */
import { enforce, type Action as PolicyAction } from '../services/policy.ts'
import type { PlatformAdapter } from '../platform/adapter.ts'
import { asDict, first, isObj, type Obj } from '../util.ts'
import type { Decision, HookEvent, HookInput, Outcome } from './types.ts'

/** The payload as a HookInput. Never throws: a payload with nothing in it gives an input with nothing in it. */
export function hookInput(adapter: PlatformAdapter, payload: Obj, event: HookEvent): HookInput {
  const toolEvent = event === 'tool_call' || event === 'tool_result'
  const toolName = toolEvent ? String(first(payload, ['tool_name', 'toolName'], '') || '') : ''
  const rawInput = toolEvent ? first(payload, ['tool_input', 'toolInput', 'toolArgs'], {}) : {}
  return Object.freeze({
    event,
    platform: adapter.name,
    sessionId: adapter.sessionId(payload),
    cwd: payload.cwd ? String(payload.cwd) : null,
    tool: toolEvent ? adapter.toolCall(payload) : null,
    toolName,
    toolInput: asDict(rawInput),
    prompt: event === 'prompt' ? String(first(payload, ['prompt', 'userPrompt'], '') || '') : '',
    transcript: (() => {
      const t = first(payload, ['transcript_path', 'transcriptPath'])
      return t ? String(t) : null
    })(),
    payload,
  })
}

/** An outcome as a list of decisions, `allow` dropped. */
export function decisions(o: Outcome): Decision[] {
  const list = Array.isArray(o) ? o : o ? [o] : []
  return list.filter((d): d is Decision => isObj(d) && typeof d.action === 'string' && d.action !== 'allow')
}

/** Wrap output an adapter built (`adapter.notify(...)` and friends) as a decision; null stays nothing. */
export const native = (output: Obj | null | undefined): Decision | null => (output ? { action: 'native', output } : null)

const CONTROL: PolicyAction[] = ['interrupt', 'block', 'deny', 'ask']

/** Does this decision pause the prompt or end the turn? A prompt run stops at the first one that does. */
export function isStop(d: Decision): boolean {
  if (d.action === 'block' || d.action === 'interrupt') return true
  return d.action === 'native' && (d.output.decision === 'block' || d.output.continue === false)
}

/** Join platform outputs into one: notices and notes are joined, any other field keeps its first value. */
export function mergeOutputs(outs: (Obj | null | undefined)[]): Obj | null {
  const out: Obj = {}
  for (const o of outs) {
    if (!o) continue
    for (const [k, v] of Object.entries(o)) {
      if (k === 'systemMessage' && typeof v === 'string') {
        const t = v.trim()
        if (t) out.systemMessage = out.systemMessage ? `${out.systemMessage}\n${t}` : t
      } else if (k === 'hookSpecificOutput' && isObj(v)) {
        const into: Obj = isObj(out.hookSpecificOutput) ? out.hookSpecificOutput : {}
        for (const [hk, hv] of Object.entries(v)) {
          if (hk === 'additionalContext' && typeof hv === 'string') {
            const t = hv.trim()
            if (t) into.additionalContext = into.additionalContext ? `${into.additionalContext}\n\n${t}` : t
          } else if (!(hk in into)) {
            into[hk] = hv
          }
        }
        out.hookSpecificOutput = into
      } else if (!(k in out)) {
        out[k] = v
      }
    }
  }
  if (isObj(out.hookSpecificOutput) && Object.keys(out.hookSpecificOutput).every((k) => k === 'hookEventName')) delete out.hookSpecificOutput
  return Object.keys(out).length ? out : null
}

const joined = (ds: Decision[], sep: string) =>
  [...new Set(ds.map((d) => ('message' in d ? d.message.trim() : '')).filter(Boolean))].join(sep)

/** Every decision of one hook run as the platform's output (null: print nothing). */
export function render(adapter: PlatformAdapter, input: HookInput, all: Decision[]): Obj | null {
  const ds = all.filter((d) => d.action !== 'allow')
  if (!ds.length) return null
  if (input.event === 'prompt') {                               // the first pause decides alone
    const pause = ds.find(isStop)
    if (pause?.action === 'native') return pause.output
    if (pause && 'message' in pause) return enforce(adapter, pause.action as PolicyAction, pause.message, input.event)
  }
  const outs: (Obj | null)[] = []
  const control = CONTROL.find((a) => ds.some((d) => d.action === a))
  if (control) outs.push(enforce(adapter, control, joined(ds.filter((d) => d.action === control), '\n\n'), input.event))
  const replace = ds.find((d) => d.action === 'replace')
  if (replace?.action === 'replace') outs.push(adapter.replaceOutput(input.payload, replace.output))
  for (const d of ds) if (d.action === 'native') outs.push(d.output)
  const context = joined(ds.filter((d) => d.action === 'context'), '\n\n')
  if (context) outs.push(enforce(adapter, 'context', context, input.event))
  const warn = joined(ds.filter((d) => d.action === 'warn'), '\n')
  if (warn) outs.push(enforce(adapter, 'warn', warn, input.event))
  const terminal = joined(ds.filter((d) => d.action === 'terminal'), ' · ')
  if (terminal) outs.push(adapter.terminalNotice(terminal))
  return mergeOutputs(outs)
}
