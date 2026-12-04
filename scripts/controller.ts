#!/usr/bin/env node
/**
 * agentarium / controller: one process, one decision and one message per hook event.
 *
 * Every hook file entry runs the controller (they are generated from scripts/mods.ts). For the event
 * it is given, it reads the payload once, translates it once through the platform's adapter, runs
 * every mod subscribed to that event in order, in this one process, and prints one merged output
 * (agentarium/core/dispatch.ts). A Bash call used to start five Node.js processes, each parsing the
 * same transcript; it now starts one.
 *
 * On a prompt the stronger decision wins by order:
 *   1. till        records the prompt (never says anything)
 *   2. budget      a limit reached pauses the prompt: nothing else runs (premium on Copilot)
 *   3. hold-up     a huge paste or a blatantly broad ask pauses the prompt
 *   4. sommelier   picks the model (it routes down harder as the budget runs out)
 *   5. haggle      prices the task; a quote over the cap pauses the prompt
 *   6. ballast · doggybag · blinkers · parrot   advice for the next steps
 * The first helper to pause the prompt decides alone. On every other event every handler runs (each
 * guard still records what it saw) and the strongest decision wins: interrupt, deny, ask, then notices.
 * Each helper keeps its own switch, and a helper that throws is skipped: the others still run, and a
 * crash never blocks anything.
 *
 * Each step has a time limit (agentarium/core/limits.ts): 3 seconds on a tool call, 5 on a prompt, 20 at
 * turn end and session end. A helper still waiting at its limit is left behind and its decisions dropped,
 * so the others' still reach the platform; once the hook's own timeout is 2 seconds away, the helpers not
 * yet started are skipped.
 *
 * Every run times each step (loading it included) in controller_events, so `agentarium doctor` can
 * name a helper that slows every prompt or tool call down, or one that timed out.
 *
 * Usage (hook command):   controller.ts <event> [source]     event = prompt (default) | tool_call | tool_result |
 *                                                            subagent_end | compact | notification | turn_end |
 *                                                            session_start | session_end
 *                                                            source = claude-code (default) | copilot | vscode
 *                         controller.ts explain [source]     what runs on each event, in order
 *                         controller.ts latency [--json]     each step's median and p90 time, slow ones flagged
 * Env: AGENTARIUM_CONTROLLER_SKIP     comma-separated helpers to leave out, e.g. "parrot,blinkers"
 *      AGENTARIUM_CONTROLLER_TIMING   on (default) | off: don't record step times
 *      AGENTARIUM_CONTROLLER_SLOW_MS  a step whose median time is at least this is flagged (default 150)
 *      AGENTARIUM_CONTROLLER_STEP_MS  the longest one step may take, in ms, on every event (0: no limit;
 *                                     default: per event, as above)
 * Always exits 0. Errors go to <db>.err.
 */
import { existsSync } from 'node:fs'

import { defaultDbPath } from '../agentarium/config.ts'
import { dispatch, HOOK_EVENTS, isHookEvent, logger, mergeOutputs, stepsFor as coreSteps, write, type Dispatched,
  type HookEvent } from '../agentarium/core/index.ts'
import { withDb } from '../agentarium/engine/db.ts'
import { getAdapter } from '../agentarium/platform/registry.ts'
import { isMain, readStdin, type Obj } from '../agentarium/util.ts'
import { MODS } from './mods.ts'

/** One helper as the controller runs it. `run` names the handler when it isn't the event's usual one. */
export type Step = { name: string, run: string, blocks: boolean, about: string }

/** The helpers an event runs on a platform, in order (from the catalogue), the separate-process ones included. */
export function stepsFor(source: string, event: HookEvent = 'prompt'): Step[] {
  return coreSteps(MODS, event, getAdapter(source), undefined, { inProcess: false }).steps
    .map(({ mod, sub }) => ({ name: mod.id, run: sub.run, blocks: Boolean(sub.pauses), about: mod.summary }))
}

/** The prompt-time helpers on each platform. */
export const STEPS: Step[] = stepsFor('claude-code')
export const COPILOT_STEPS: Step[] = stepsFor('copilot')
export const VSCODE_STEPS: Step[] = stepsFor('vscode')

export type Decided = { output: Obj | null, ran: string[], decidedBy: string | null,
  /** milliseconds each step took, in order, then 'total' */
  timings?: [string, number][] }

const skipped = () => new Set((process.env.AGENTARIUM_CONTROLLER_SKIP ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean))

/** Run every handler subscribed to `event` on one payload. */
export function run(event: HookEvent, raw: string, source = 'claude-code', skip: ReadonlySet<string> = skipped()): Promise<Dispatched> {
  return dispatch(event, source, raw, MODS, { skip })
}

/** The prompt run: the first helper to pause the prompt decides alone. */
export async function decide(raw: string, source = 'claude-code', skip: ReadonlySet<string> = new Set()): Promise<Decided> {
  const d = await run('prompt', raw, source, skip)
  return { output: d.output, ran: d.ran, decidedBy: d.decidedBy, timings: d.timings }
}

/** Platform outputs merged the way the controller merges them: the first pause wins alone; otherwise one
 *  message and one note for the model. */
export function combine(results: [string, Obj[]][]): Decided {
  const ran: string[] = []
  const all: Obj[] = []
  for (const [name, outs] of results) {
    ran.push(name)
    for (const o of outs) {
      if (o.decision === 'block' || o.continue === false) return { output: o, ran, decidedBy: name }
      all.push(o)
    }
  }
  return { output: mergeOutputs(all), ran, decidedBy: null }
}

// ---- latency ------------------------------------------------------------------------------------

export const slowMs = () => Number(process.env.AGENTARIUM_CONTROLLER_SLOW_MS) > 0 ? Number(process.env.AGENTARIUM_CONTROLLER_SLOW_MS) : 150

export type StepLatency = { step: string, source: string, event: string, prompts: number, median: number, p90: number, share: number, slow: boolean,
  /** Runs in which the step was left behind at its time limit. */
  timedOut: number }

const pct = (xs: number[], p: number) => {
  const v = [...xs].sort((a, b) => a - b)
  return v.length ? v[Math.min(v.length - 1, Math.floor(p * (v.length - 1) + 0.5))] : 0
}

/** Each step's median and p90 time over the last `runs` runs per platform and event, and its share of the
 *  median run, and how often it timed out. A step is slow when its median is at least slowMs(). Rows from
 *  before the event column was added count as prompts. */
export function latency(dbPath = defaultDbPath(), runs = 200): StepLatency[] {
  if (!existsSync(dbPath)) return []
  try {
    return withDb(dbPath, (db) => {
      if (!db.tables().has('controller_events')) return []
      const cols = db.columns('controller_events')
      const ev = cols.has('event') ? "COALESCE(event, 'prompt')" : "'prompt'"
      const late = cols.has('timed_out') ? 'COALESCE(timed_out, 0)' : '0'
      const out: StepLatency[] = []
      for (const { source, event } of db.all(`SELECT DISTINCT source, ${ev} AS event FROM controller_events ORDER BY source, event`)) {
        const rows = db.all(`SELECT step, ms, ${late} AS timed_out FROM controller_events WHERE source=? AND ${ev}=? AND run IN
          (SELECT run FROM controller_events WHERE source=? AND ${ev}=? AND step='total' ORDER BY id DESC LIMIT ?)`, source, event, source, event, runs)
        const by = new Map<string, number[]>()
        const timedOut = new Map<string, number>()
        for (const r of rows) {
          by.set(String(r.step), [...(by.get(String(r.step)) ?? []), Number(r.ms)])
          if (Number(r.timed_out)) timedOut.set(String(r.step), (timedOut.get(String(r.step)) ?? 0) + 1)
        }
        const total = pct(by.get('total') ?? [], 0.5)
        for (const [step, ms] of by) {
          if (step === 'total') continue
          const median = pct(ms, 0.5)
          out.push({ step, source: String(source), event: String(event), prompts: ms.length, median, p90: pct(ms, 0.9),
            share: total > 0 ? median / total : 0, slow: median >= slowMs(), timedOut: timedOut.get(step) ?? 0 })
        }
        out.push({ step: 'total', source: String(source), event: String(event), prompts: (by.get('total') ?? []).length, median: total,
          p90: pct(by.get('total') ?? [], 0.9), share: 1, slow: false, timedOut: 0 })
      }
      return out
    }, { readOnly: true })
  } catch {
    return []
  }
}

const EVENT_WORD: Record<string, string> = { prompt: 'prompt', tool_call: 'tool call', tool_result: 'tool result', turn_end: 'turn end',
  session_start: 'session start', session_end: 'session end', subagent_end: 'subagent end', compact: 'compaction', notification: 'notification' }

/** The latency table as lines for `agentarium doctor`, or one line when nothing is recorded. */
export function latencyLines(rows = latency()): string[] {
  if (!rows.length) return ['  hook time    nothing recorded yet (the controller times each hook run)']
  const L: string[] = []
  for (const key of [...new Set(rows.map((r) => `${r.source}\u0000${r.event}`))]) {
    const [src, event] = key.split('\u0000')
    const rs = rows.filter((r) => r.source === src && r.event === event)
    const total = rs.find((r) => r.step === 'total')!
    const word = EVENT_WORD[event] ?? event
    L.push(`  ${`${word} time`.padEnd(19)} ${src}: ~${Math.round(total.median)} ms a ${word} (p90 ${Math.round(total.p90)} ms, last ${total.prompts})`)
    for (const r of rs.filter((x) => x.step !== 'total').sort((a, b) => b.median - a.median)) {
      L.push(`    ${r.step.padEnd(12)} ${String(Math.round(r.median)).padStart(5)} ms  p90 ${String(Math.round(r.p90)).padStart(5)} ms  ` +
        `${String(Math.round(r.share * 100)).padStart(3)}%` + (r.slow ? `  ! slows every ${word}: AGENTARIUM_CONTROLLER_SKIP=${r.step} leaves it out` : '') +
        (r.timedOut ? `  ! timed out ${r.timedOut} of ${r.prompts}` : ''))
    }
  }
  return L
}

// ---- the command --------------------------------------------------------------------------------

function explain(source: string): string {
  const adapter = getAdapter(source)
  const L: string[] = []
  for (const event of HOOK_EVENTS) {
    if (!adapter.hasEvent(event)) continue
    const steps = stepsFor(source, event)
    if (!steps.length) continue
    L.push(`${event} (${adapter.nativeEvents[event] ?? event})`)
    steps.forEach((s, i) => L.push(`  ${i + 1}. ${`${s.name}${s.run !== event && s.run !== 'prompt' && s.run !== 'guard' ? ` ${s.run}` : ''}`.padEnd(18)} ` +
      `${s.about}${s.blocks ? ' (can pause the prompt)' : ''}`))
  }
  return L.join('\n')
}

export async function main(argv: string[]): Promise<number> {
  const [cmd = 'prompt', source = 'claude-code'] = argv
  if (cmd === 'latency') {
    const rows = latency()
    process.stdout.write(argv.includes('--json') ? JSON.stringify(rows, null, 2) + '\n' : latencyLines(rows).join('\n') + '\n')
    return 0
  }
  if (cmd === 'explain') {
    process.stdout.write(explain(source) + '\n')
    return 0
  }
  if (!isHookEvent(cmd)) {
    process.stderr.write(`controller: ${cmd} is not a hook event (${HOOK_EVENTS.join(', ')}), explain or latency\n`)
    return 0                                              // a hook must never fail
  }
  try {
    const d = await run(cmd, readStdin(), source)
    await write(d.output, d.abandoned > 0)
  } catch (e) {
    logger(`controller ${cmd}`).error('run', e)
  }
  return 0
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
