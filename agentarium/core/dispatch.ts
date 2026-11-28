/**
 * The dispatcher: one process per hook event, running every mod subscribed to it.
 *
 * Claude Code used to start a Node.js process per hook: five for one Bash call, each reading the same
 * payload and parsing the same transcript. dispatch() reads the payload once, translates it once
 * (hookInput), runs each subscribed handler in order in the same process, and renders all their
 * decisions as one output (hook.ts render). A handler that throws is logged and skipped; the others
 * still run, and the hook still exits 0.
 *
 * Per event: on `prompt` the first handler that pauses the prompt decides alone and the rest don't run
 * (the budget's pause beats a quote). On every other event every handler runs, so each guard still
 * records what it saw, and the strongest decision wins.
 *
 * Each run's step times go to controller_events (AGENTARIUM_CONTROLLER_TIMING=off to stop), so
 * `agentarium doctor` can name a step that slows every prompt or tool call down.
 */
import { defaultDbPath } from '../config.ts'
import { withDb } from '../engine/db.ts'
import * as events from '../engine/events.ts'
import { getAdapter } from '../platform/registry.ts'
import { isObj, now, readStdin, setStdin, type Obj } from '../util.ts'
import { decisions, hookInput, isStop, render } from './hook.ts'
import { logger } from './log.ts'
import { loadModule, provide, runsOn, stepsFor, type Skipped, type Step } from './mod.ts'
import { settingValue } from './settings.ts'
import type { Decision, HookContext, HookEvent, HookInput, ModDefinition, ModModule } from './types.ts'
import type { PlatformAdapter } from '../platform/adapter.ts'

export type StepResult = { mod: string, run: string, ms: number, decisions: Decision[], error: string | null }

export type Dispatched = {
  output: Obj | null
  input: HookInput
  /** Mods that ran, in order. */
  ran: string[]
  /** On a prompt: the mod whose pause decided it. */
  decidedBy: string | null
  skipped: Skipped[]
  results: StepResult[]
  /** Milliseconds per step, then 'total'. */
  timings: [string, number][]
}

/** The hook payload as an object; {} for anything else (empty, not JSON, not an object). */
export function parsePayload(raw: string): Obj {
  if (!raw.trim()) return {}
  try {
    const v = JSON.parse(raw)
    return isObj(v) ? v : {}
  } catch {
    return {}
  }
}

/** The context a mod's handler gets. */
export function context(mod: ModDefinition, adapter: PlatformAdapter, input: HookInput, dbPath: string,
  mods: readonly ModDefinition[]): HookContext {
  return {
    adapter,
    dbPath,
    mod: mod.id,
    log: logger(mod.id, dbPath),
    record: (table, fields) => {
      const cols = events.TABLES[table] ?? ''
      const filled: Record<string, string | number | null> = {}
      if (cols.includes('session_id TEXT') && !('session_id' in fields)) filled.session_id = input.sessionId
      if (cols.includes('source TEXT') && !('source' in fields)) filled.source = adapter.name
      events.log(dbPath, table, { ...filled, ...fields })
    },
    setting: (env) => {
      const spec = mod.settings.find((s) => s.env === env)
      if (!spec) throw new Error(`${mod.id} reads ${env} but doesn't declare it`)
      return settingValue(spec)
    },
    use: async <T>(id: string) => {
      if (!mod.dependsOn.includes(id)) throw new Error(`${mod.id} uses ${id} without listing it in dependsOn`)
      const dep = mods.find((m) => m.id === id)
      if (!dep) throw new Error(`${id} is not a mod`)
      return (await loadModule(dep)).api as T
    },
  }
}

export type DispatchOptions = {
  /** Mods to leave out (AGENTARIUM_CONTROLLER_SKIP). */
  skip?: ReadonlySet<string>
  /** Run only these steps (a script running its own handler). Default: every subscribed one. */
  only?: (step: Step) => boolean
  /** Record step times (default: AGENTARIUM_CONTROLLER_TIMING). */
  record?: boolean
  /** A hook command named the handler itself: skip the platform and event checks. */
  direct?: boolean
}

/** Run every handler subscribed to `event` on one payload; never throws. */
export async function dispatch(event: HookEvent, source: string, raw: string, mods: readonly ModDefinition[],
  opts: DispatchOptions = {}): Promise<Dispatched> {
  const start = performance.now()
  const adapter = getAdapter(source)
  const dbPath = defaultDbPath()
  const input = hookInput(adapter, parsePayload(raw), event)
  const found = stepsFor(mods, event, adapter, input, { skip: opts.skip, direct: opts.direct })
  const steps = opts.only ? found.steps.filter(opts.only) : found.steps
  const all: Decision[] = []
  const results: StepResult[] = []
  const ran: string[] = []
  const timings: [string, number][] = []
  const started = new Map<string, { module: ModModule, ctx: HookContext }>()
  let decidedBy: string | null = null
  const exit = process.exitCode
  setStdin(raw)                       // code below a handler that still reads stdin gets the same payload
  try {
    for (const step of steps) {
      const t0 = performance.now()
      const ctx = context(step.mod, adapter, input, dbPath, mods)
      let got: Decision[] = []
      let error: string | null = null
      try {
        const module = await loadModule(step.mod)
        if (!started.has(step.mod.id)) {
          started.set(step.mod.id, { module, ctx })
          await module.init?.(ctx)
        }
        const handler = module.hooks?.[step.sub.run]
        if (typeof handler !== 'function') throw new Error(`no '${step.sub.run}' handler in its hooks`)
        got = decisions(await handler(input, ctx))
      } catch (e) {
        error = e instanceof Error ? e.message : String(e)
        ctx.log.error(`${event} ${step.sub.run}`, e)
      }
      const ms = performance.now() - t0
      all.push(...got)
      ran.push(step.mod.id)
      timings.push([step.mod.id, ms])
      results.push({ mod: step.mod.id, run: step.sub.run, ms, decisions: got, error })
      if (event === 'prompt' && got.some(isStop)) {
        decidedBy = step.mod.id
        break
      }
    }
  } finally {
    for (const [, { module, ctx }] of [...started].reverse()) {
      try {
        await module.cleanup?.(ctx)
      } catch (e) {
        ctx.log.error('cleanup', e)
      }
    }
    setStdin(null)
    process.exitCode = exit
  }
  let output: Obj | null = null
  try {
    output = render(adapter, input, all)
  } catch (e) {
    logger(`controller ${event}`, dbPath).error('render', e)
  }
  timings.push(['total', performance.now() - start])
  if (opts.record ?? timingOn()) record(dbPath, input, event, timings)
  return { output, input, ran, decidedBy, skipped: found.skipped, results, timings }
}

/** A script running one of its own handlers as a hook (`diet.ts measure claude-code`, as the hook files did
 *  before the controller ran every event): stdin in, that handler alone, its output out. Always 0. */
export async function runOwn(mods: readonly ModDefinition[], id: string, run: string, source: string,
  own?: ModModule, raw: string = readStdin()): Promise<number> {
  const log = logger(`${id} ${run}`)
  try {
    if (own) provide(id, own)
    const mod = mods.find((m) => m.id === id)
    const subs = mod?.hooks.filter((h) => h.run === run) ?? []
    const platform = getAdapter(source).name
    const sub = subs.find((h) => runsOn(h, platform)) ?? subs[0]
    if (!mod || !sub) {
      log.warn(`no ${run} handler is declared for ${id}`)
      return 0
    }
    const d = await dispatch(sub.event, source, raw, mods, { only: (s) => s.mod === mod && s.sub === sub, direct: true, record: false })
    if (d.output) process.stdout.write(JSON.stringify(d.output) + '\n')
  } catch (e) {
    log.error('hook run', e)
  }
  return 0
}

const timingOn = () => (process.env.AGENTARIUM_CONTROLLER_TIMING ?? 'on').trim().toLowerCase() !== 'off'
const KEEP_ROWS = 20_000

/** Store one run's step times in controller_events (the event column tells prompt runs from tool runs). Never throws. */
export function record(dbPath: string, input: HookInput, event: HookEvent, timings: [string, number][]): void {
  if (timings.length < 2) return                       // nothing ran: nothing worth a row
  try {
    withDb(dbPath, (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS controller_events(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, session_id TEXT,
        run TEXT, source TEXT, step TEXT, ms REAL, event TEXT)`)
      if (!db.columns('controller_events').has('event')) db.exec('ALTER TABLE controller_events ADD COLUMN event TEXT')
      const ts = now()
      const run = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      db.transaction(() => {
        for (const [step, ms] of timings) {
          db.run('INSERT INTO controller_events(ts,session_id,run,source,step,ms,event) VALUES(?,?,?,?,?,?,?)', ts, input.sessionId, run,
            input.platform, step, Math.round(ms * 10) / 10, event)
        }
        db.run('DELETE FROM controller_events WHERE id <= (SELECT MAX(id) FROM controller_events) - ?', KEEP_ROWS)
      })
    })
  } catch (e) {
    logger('controller timing', dbPath).error('record', e)
  }
}
