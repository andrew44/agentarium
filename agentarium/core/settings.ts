/**
 * Settings, declared and checked. Each mod declares the AGENTARIUM_* settings it reads (scripts/mods.ts);
 * the ones every part shares are declared here. profile.ts has already filled the environment from
 * ~/.agentarium/config.json and the profile by the time anything reads a setting, so the environment is
 * the one place to look.
 *
 * A setting with `values` is a choice and one with `number` a number: anything else falls back to the
 * default, and check() reports it, so a typo (`AGENTARIUM_DIET=blcok`, `AGENTARIUM_DEIT=off`) is
 * named by `agentarium doctor` instead of being silently ignored.
 */
import type { SettingSpec } from './types.ts'

/** Settings that belong to no one mod. */
export const SHARED_SETTINGS: readonly SettingSpec[] = [
  { env: 'AGENTARIUM_HOME', about: 'the data folder', default: '~/.agentarium' },
  { env: 'AGENTARIUM_DB', about: "till's database", default: '$AGENTARIUM_HOME/till.db' },
  { env: 'AGENTARIUM_PROFILE', about: 'frugal, balanced or quality', default: 'balanced', values: ['frugal', 'balanced', 'quality'] },
  { env: 'AGENTARIUM_CURRENCY', about: 'money shown in GBP, USD or EUR', default: 'GBP', values: ['GBP', 'USD', 'EUR', 'gbp', 'usd', 'eur'] },
  { env: 'AGENTARIUM_DEBUG', about: 'log what each hook did to stderr', default: 'off', values: ['1', 'on', 'true', '0', 'off', 'false'] },
  { env: 'AGENTARIUM_TELEMETRY', about: 'store the shared lifecycle events', default: 'on', values: ['on', 'off'] },
  { env: 'AGENTARIUM_BACKUPS', about: 'database copies kept across upgrades', default: '3', number: { min: 0 } },
  { env: 'AGENTARIUM_CONTROLLER_SKIP', about: 'helpers the controller leaves out (comma-separated)', default: '' },
  { env: 'AGENTARIUM_CONTROLLER_TIMING', about: "record each step's time", default: 'on', values: ['on', 'off'] },
  { env: 'AGENTARIUM_CONTROLLER_SLOW_MS', about: 'a step at least this slow is flagged', default: '150', number: { min: 1 } },
  { env: 'AGENTARIUM_CONTROLLER_STEP_MS', about: 'the longest the controller waits for one step, in ms (0: no limit)', default: '', number: { min: 0 } },
  { env: 'AGENTARIUM_COMPILE_CACHE', about: 'reuse compiled TypeScript between hook runs', default: 'on', values: ['on', 'off'] },
]

/** AGENTARIUM_* names read outside the mods and the shared list: kept here so check() knows them.
 *  The tests fail when code reads a name that is in neither list. */
export const OTHER_NAMES: readonly string[] = [
  'AGENTARIUM_ASCII', 'AGENTARIUM_BAND', 'AGENTARIUM_CACHE_TTL', 'AGENTARIUM_COPILOT_ALLOWANCE', 'AGENTARIUM_COPILOT_HOME',
  'AGENTARIUM_COPILOT_MULTIPLIER', 'AGENTARIUM_COPILOT_MULTIPLIERS', 'AGENTARIUM_DEVELOPER', 'AGENTARIUM_LLM', 'AGENTARIUM_LLM_KEY',
  'AGENTARIUM_LLM_MODEL', 'AGENTARIUM_LLM_TIMEOUT', 'AGENTARIUM_LLM_URL', 'AGENTARIUM_OUTLOOK', 'AGENTARIUM_PLAN', 'AGENTARIUM_PROJECT',
  'AGENTARIUM_REF', 'AGENTARIUM_REPO', 'AGENTARIUM_ROOT', 'AGENTARIUM_SKILL_MAP', 'AGENTARIUM_STATUSLINE', 'AGENTARIUM_STORE_PROMPT',
  'AGENTARIUM_THEME', 'AGENTARIUM_TIMER_ICONS', 'AGENTARIUM_USD_EUR', 'AGENTARIUM_USD_GBP',
]

export type SettingProblem = { env: string, value: string, problem: string, using: string }

/** The value in effect for `spec`: the environment's when it is valid, else the default. */
export function settingValue(spec: SettingSpec, env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env[spec.env] ?? '').trim()
  return raw && !problem(spec, raw) ? (spec.values ? raw.toLowerCase() : raw) : spec.default
}

/** Why `raw` is not a valid value for `spec`, or null when it is. */
export function problem(spec: SettingSpec, raw: string): string | null {
  const v = raw.trim()
  if (spec.values && !spec.values.map((x) => x.toLowerCase()).includes(v.toLowerCase())) {
    return `not one of ${[...new Set(spec.values.map((x) => x.toLowerCase()))].join(', ')}`
  }
  if (spec.number) {
    const n = Number(v.replace(/^[£€$]+/, '').replaceAll(',', '').replace(/%$/, ''))
    if (!Number.isFinite(n)) return 'not a number'
    if (spec.number.min !== undefined && n < spec.number.min) return `below ${spec.number.min}`
    if (spec.number.max !== undefined && n > spec.number.max) return `above ${spec.number.max}`
  }
  return null
}

/** Every AGENTARIUM_* value in `env` that is invalid, and every name nobody reads (most likely a typo). */
export function check(specs: readonly SettingSpec[], env: NodeJS.ProcessEnv = process.env, known: readonly string[] = OTHER_NAMES): SettingProblem[] {
  const byName = new Map([...SHARED_SETTINGS, ...specs].map((s) => [s.env, s]))
  const names = new Set([...byName.keys(), ...known])
  const out: SettingProblem[] = []
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith('AGENTARIUM_') || value === undefined || !value.trim()) continue
    const spec = byName.get(name)
    if (spec) {
      const p = problem(spec, value)
      if (p) out.push({ env: name, value, problem: p, using: spec.default })
    } else if (!names.has(name)) {
      const near = closest(name, [...names])
      out.push({ env: name, value, problem: `no part of agentarium reads it${near ? ` (did you mean ${near}?)` : ''}`, using: 'ignored' })
    }
  }
  return out.sort((a, b) => a.env.localeCompare(b.env))
}

/** The known name within two edits of `name`, if there is exactly one nearest. */
function closest(name: string, names: string[]): string | null {
  let best: string | null = null
  let bestD = 3
  for (const n of names) {
    const d = distance(name, n, bestD)
    if (d < bestD) {
      best = n
      bestD = d
    }
  }
  return best
}

/** Levenshtein distance, giving up once it passes `cap`. */
function distance(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) >= cap) return cap
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let low = i
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      low = Math.min(low, cur[j])
    }
    if (low >= cap) return cap
    prev = cur
  }
  return prev[b.length]
}
