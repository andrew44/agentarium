/**
 * Mods: the unit every agentarium helper is built as (diet, groundhog, sommelier ...).
 *
 * A mod is declared once (scripts/mods.ts), with its id, settings, dependencies, the tables it
 * writes and the events it subscribes to, and its code is loaded only when one of its handlers is
 * about to run. Mods never import each other's hook code: a mod that needs another's functions lists
 * it in `dependsOn` and calls `ctx.use(id)`, which returns that mod's `api` export.
 *
 *   defineMod()   fills the defaults (version, empty lists) and freezes the definition
 *   validate()    duplicate ids, unknown or circular dependencies, events and platforms that don't exist
 *   ordered()     the mods with every dependency before the mods that use it
 *   stepsFor()    the handlers to run for one event on one platform, in order, with the reasons others were skipped
 *   loadModule()  a mod's code, imported once per process
 *
 * Nothing here is platform-specific: a step is skipped when its platform lacks the event or a
 * capability it requires, never simulated.
 */
import { VERSION } from '../index.ts'
import type { PlatformAdapter } from '../platform/adapter.ts'
import { HOOK_EVENTS, PLATFORMS, type HookEvent, type HookInput, type ModDefinition, type ModModule, type Subscription } from './types.ts'
import { settingValue } from './settings.ts'

type ModSpec = Pick<ModDefinition, 'id' | 'summary' | 'load'> & Partial<Omit<ModDefinition, 'id' | 'summary' | 'load'>>

/** A mod definition with its defaults filled in. */
export function defineMod(spec: ModSpec): ModDefinition {
  const settings = spec.settings ?? []
  const own = `AGENTARIUM_${spec.id.toUpperCase()}`
  return Object.freeze({
    name: spec.id,
    version: VERSION,
    dependsOn: [],
    tables: [],
    hooks: [],
    ...spec,
    settings,
    switch: spec.switch === undefined ? (settings.some((s) => s.env === own) ? own : null) : spec.switch,
  })
}

/** The setting that switches a mod off, or null when it has none. */
export const switchOf = (m: ModDefinition) => (m.switch ? m.settings.find((s) => s.env === m.switch) ?? null : null)

/** Is the mod switched off (its AGENTARIUM_<ID> set to off)? */
export function isOff(m: ModDefinition, env: NodeJS.ProcessEnv = process.env): boolean {
  const s = switchOf(m)
  return s !== null && settingValue(s, env) === 'off'
}

/** Everything wrong with a set of mods, as sentences (empty: nothing). */
export function validate(mods: readonly ModDefinition[]): string[] {
  const problems: string[] = []
  const ids = new Map<string, number>()
  for (const m of mods) ids.set(m.id, (ids.get(m.id) ?? 0) + 1)
  for (const [id, n] of ids) if (n > 1) problems.push(`${id}: declared ${n} times`)
  const envs = new Map<string, string>()
  for (const m of mods) {
    if (!/^[a-z][a-z0-9]*$/.test(m.id)) problems.push(`${m.id}: an id is one lower-case word (scripts, tables and settings use it)`)
    for (const d of m.dependsOn) if (!ids.has(d)) problems.push(`${m.id}: depends on ${d}, which isn't a mod`)
    for (const s of m.settings) {
      if (!/^AGENTARIUM_[A-Z0-9_]+$/.test(s.env)) problems.push(`${m.id}: ${s.env} is not an AGENTARIUM_ setting`)
      const other = envs.get(s.env)
      if (other && other !== m.id) problems.push(`${m.id}: ${s.env} is already declared by ${other}`)
      envs.set(s.env, m.id)
      if (s.values && !s.values.includes(s.default)) problems.push(`${m.id}: ${s.env} defaults to ${s.default}, which isn't one of its values`)
    }
    if (m.switch && !m.settings.some((s) => s.env === m.switch)) problems.push(`${m.id}: its switch ${m.switch} isn't one of its settings`)
    if (m.switch && !m.settings.find((s) => s.env === m.switch)?.values?.includes('off')) problems.push(`${m.id}: its switch ${m.switch} has no off`)
    for (const h of m.hooks) {
      if (!(HOOK_EVENTS as readonly string[]).includes(h.event)) problems.push(`${m.id}: ${h.event} is not a hook event`)
      if (h.platforms !== 'all') {
        for (const p of h.platforms) if (!(PLATFORMS as readonly string[]).includes(p)) problems.push(`${m.id}: ${p} is not a platform`)
        if (!h.platforms.length) problems.push(`${m.id} ${h.run}: runs on no platform`)
      }
      if (h.limitMs !== undefined && !(h.limitMs > 0)) problems.push(`${m.id} ${h.run}: limitMs must be more than 0`)
    }
  }
  const cycle = findCycle(mods)
  if (cycle) problems.push(`circular dependency: ${cycle.join(' -> ')}`)
  return problems
}

function findCycle(mods: readonly ModDefinition[]): string[] | null {
  const by = new Map(mods.map((m) => [m.id, m]))
  const state = new Map<string, 'visiting' | 'done'>()
  const path: string[] = []
  const visit = (id: string): string[] | null => {
    if (state.get(id) === 'done') return null
    if (state.get(id) === 'visiting') return [...path.slice(path.indexOf(id)), id]
    state.set(id, 'visiting')
    path.push(id)
    for (const d of by.get(id)?.dependsOn ?? []) {
      const c = visit(d)
      if (c) return c
    }
    path.pop()
    state.set(id, 'done')
    return null
  }
  for (const m of mods) {
    const c = visit(m.id)
    if (c) return c
  }
  return null
}

/** The mods with each one's dependencies before it (declaration order otherwise). Throws on a cycle. */
export function ordered(mods: readonly ModDefinition[]): ModDefinition[] {
  const cycle = findCycle(mods)
  if (cycle) throw new Error(`circular dependency: ${cycle.join(' -> ')}`)
  const by = new Map(mods.map((m) => [m.id, m]))
  const out: ModDefinition[] = []
  const seen = new Set<string>()
  const add = (m: ModDefinition) => {
    if (seen.has(m.id)) return
    seen.add(m.id)
    for (const d of m.dependsOn) {
      const dep = by.get(d)
      if (dep) add(dep)
    }
    out.push(m)
  }
  for (const m of mods) add(m)
  return out
}

export type Step = { mod: ModDefinition, sub: Subscription }
export type Skipped = { mod: string, run: string, why: string }

/** Does the subscription run on this platform? `all` takes in a platform agentarium has no adapter for. */
export const runsOn = (sub: Subscription, platform: string) => sub.platforms === 'all' || (sub.platforms as readonly string[]).includes(platform)

/** Exact names separated by |, as hook matchers write them. */
export const matches = (pattern: string, subject: string) => pattern.split('|').map((s) => s.trim()).includes(subject)

/** What a step's `match` is tested against: the tool's own name, or a notification's type. */
export function subject(input: HookInput): string {
  if (input.event === 'notification') return String(input.payload.notification_type ?? input.payload.notificationType ?? '')
  return input.toolName
}

/** The handlers to run for `input` on `adapter`'s platform, in order, and why each other one won't run.
 *  Without `input` (generating hook files) only the platform, event and capabilities are checked. */
export function stepsFor(mods: readonly ModDefinition[], event: HookEvent, adapter: PlatformAdapter, input?: HookInput,
  opts: { skip?: ReadonlySet<string>, env?: NodeJS.ProcessEnv, inProcess?: boolean, direct?: boolean } = {}): { steps: Step[], skipped: Skipped[] } {
  const steps: Step[] = []
  const skipped: Skipped[] = []
  const platform = adapter.name
  for (const mod of mods) {
    for (const sub of mod.hooks) {
      // direct: a hook command named this handler itself, so its platform list and event aren't second-guessed
      if (sub.event !== event || (!opts.direct && !runsOn(sub, platform))) continue
      const skip = (why: string) => skipped.push({ mod: mod.id, run: sub.run, why })
      if (!opts.direct && !adapter.hasEvent(event)) skip(`${adapter.name} has no ${event} event`)
      else if (opts.inProcess !== false && sub.process) skip('runs in a process of its own')
      else if (opts.skip?.has(mod.id)) skip('left out (AGENTARIUM_CONTROLLER_SKIP)')
      else if (input && isOff(mod, opts.env)) skip(`switched off (${switchOf(mod)!.env}=off)`)
      else if (sub.requires?.some((c) => !adapter.supports(c))) skip(`${adapter.name} can't: needs ${sub.requires.filter((c) => !adapter.supports(c)).join(', ')}`)
      else if (input && sub.kinds && !sub.kinds.includes((input.tool?.kind ?? '') as never)) skip(`not a ${sub.kinds.join(' or ')} call`)
      else if (input && sub.match && !matches(sub.match, subject(input))) skip(`${subject(input) || 'nothing'} doesn't match ${sub.match}`)
      else steps.push({ mod, sub })
    }
  }
  steps.sort((a, b) => a.sub.order - b.sub.order)
  return { steps, skipped }
}

const modules = new Map<string, Promise<ModModule>>()

/** Hand over a mod's code that is already loaded: a script running its own handler can't import itself
 *  while its top-level await is still waiting for that handler. */
export function provide(id: string, module: ModModule): void {
  modules.set(id, Promise.resolve(module))
}

/** A mod's code, imported once per process (a failed import is retried next time). */
export function loadModule(mod: ModDefinition): Promise<ModModule> {
  let p = modules.get(mod.id)
  if (!p) {
    p = mod.load().catch((e) => {
      modules.delete(mod.id)
      throw e
    })
    modules.set(mod.id, p)
  }
  return p
}
