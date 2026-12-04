/**
 * How long a hook run, and each step in it, may take.
 *
 * The platform kills a hook command that outlives its timeout, and everything the run decided goes with
 * it: a guard's deny included. So the dispatcher stops waiting on a step at the step's limit, and stops
 * starting steps once the run's deadline (the hook timeout less a margin for starting Node.js and writing
 * the output) has passed. The other steps' decisions still reach the platform.
 *
 *   HOOK_TIMEOUTS   seconds the platform allows the controller on each event (the hook files use them)
 *   STEP_LIMITS     milliseconds one step may take on each event, unless it declares `limitMs`
 *   stepLimit()     one step's limit: AGENTARIUM_CONTROLLER_STEP_MS, else its own, else the event's
 *   deadline()      milliseconds a run has before the platform gives up on it
 */
import type { HookEvent, Subscription } from './types.ts'

/** Seconds each event's controller run may take. One process now runs what were several in parallel,
 *  so the events with transcript work (turn end, session end) get room for all of it. */
export const HOOK_TIMEOUTS: Record<HookEvent, number> = { session_start: 30, prompt: 30, tool_call: 15, tool_result: 15, subagent_end: 20,
  compact: 20, notification: 10, turn_end: 60, session_end: 60 }

/** Milliseconds one step may take. Turn end and session end leave room for till's label call
 *  (AGENTARIUM_LLM_TIMEOUT, at most 15 seconds) on top of reading the transcript. */
export const STEP_LIMITS: Record<HookEvent, number> = { session_start: 10_000, prompt: 5000, tool_call: 3000, tool_result: 3000,
  subagent_end: 5000, compact: 10_000, notification: 3000, turn_end: 20_000, session_end: 20_000 }

/** Seconds a hook command for these subscriptions gets: the controller's for the event, or a separate
 *  process's own (default 10). */
export function hookTimeout(event: HookEvent, subs: readonly Subscription[]): number {
  if (subs.length && subs.every((s) => s.process)) return Math.min(...subs.map((s) => s.timeout ?? 10))
  return Math.max(HOOK_TIMEOUTS[event], ...subs.map((s) => s.timeout ?? 0))
}

/** Kept back from the hook timeout for starting Node.js, loading the dispatcher and writing the output. */
export const MARGIN_MS = 2000

/** Milliseconds a run of these subscriptions has, from the dispatcher's start, before the platform gives up. */
export const deadline = (event: HookEvent, subs: readonly Subscription[]) => hookTimeout(event, subs) * 1000 - MARGIN_MS

/** One step's limit in milliseconds (Infinity: none). AGENTARIUM_CONTROLLER_STEP_MS sets every step's
 *  (0 for none); an invalid value is ignored, as check() reports it. */
export function stepLimit(event: HookEvent, sub: Subscription, env: NodeJS.ProcessEnv = process.env): number {
  const set = (env.AGENTARIUM_CONTROLLER_STEP_MS ?? '').trim()
  const n = set ? Number(set) : NaN
  if (Number.isFinite(n) && n >= 0) return n === 0 ? Infinity : n
  return sub.limitMs ?? STEP_LIMITS[event]
}
