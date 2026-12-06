/**
 * agentarium / mods: the catalogue of every helper that runs as a hook, and what it subscribes to.
 *
 * Each entry is one mod (agentarium/core/types.ts ModDefinition): its id, the settings it reads, the
 * mods it depends on, the tables it writes and, per platform, the events its handlers answer. The code
 * is in scripts/<id>.ts, which exports its handlers as `hooks`; it is imported only when a handler is
 * about to run, so a tool call loads the guards it needs and nothing else.
 *
 * The hook files are generated from this list (`node scripts/build.ts hooks`): hooks/hooks.json for
 * Claude Code, copilot-hooks.json for Copilot CLI and vscode-hooks.json for VS Code. Each event gets one
 * entry that runs the controller (scripts/controller.ts), which runs every handler below in one process.
 * Order numbers decide who is heard first; on a prompt the first pause wins.
 *
 *   node scripts/mods.ts            list the mods, their events and platforms
 *   node scripts/mods.ts --json     the same as JSON
 *   node scripts/mods.ts check      validate the catalogue and the settings in effect (exit 1 on a problem)
 *
 * Adding a mod: CONTRIBUTING.md#add-a-mod.
 */
import { checkSettings, defineMod, runOwn, validate, type HookEvent, type ModDefinition, type ModModule, type Platform } from '../agentarium/core/index.ts'
import { isMain } from '../agentarium/util.ts'

const ALL3: readonly Platform[] = ['claude-code', 'copilot', 'vscode']
const CLAUDE: readonly Platform[] = ['claude-code']
const COPILOTS: readonly Platform[] = ['copilot', 'vscode']
const onOff = (env: string, about: string, dflt = 'on') => ({ env, about, default: dflt, values: ['on', 'off'] })
// the bounds must be the ones the code applies, or `agentarium doctor` passes a value the helper then ignores
const num = (env: string, about: string, dflt: number, min = 0, max?: number) =>
  ({ env, about, default: String(dflt), number: max === undefined ? { min } : { min, max } })

export const MODS: readonly ModDefinition[] = [
  defineMod({
    id: 'till', summary: 'tags every session OPEX (run) or CAPEX (build) and records it by session id',
    settings: [onOff('AGENTARIUM_STORE_PROMPT', 'keep prompt text (off unless opted in)', 'off'),
      { env: 'AGENTARIUM_SKILL_MAP', about: 'a JSON file mapping skills to opex or capex', default: '' }],
    tables: ['sessions', 'prompt_events', 'tool_events', 'cost_events', 'telemetry_events'],
    hooks: [
      { event: 'prompt', run: 'prompt', platforms: 'all', order: 10 },
      { event: 'tool_result', run: 'tool', platforms: COPILOTS, order: 10 },
      { event: 'turn_end', run: 'finalize', platforms: ['claude-code', 'vscode'], order: 10 },
      { event: 'session_end', run: 'finalize', platforms: ['claude-code', 'copilot'], order: 10 },
    ],
    load: () => import('./till.ts'),
  }),
  defineMod({
    id: 'budget', summary: 'pauses the prompt once a daily, session or monthly limit is reached',
    settings: [{ env: 'AGENTARIUM_BUDGET_MODE', about: 'block, warn or off', default: 'block', values: ['block', 'warn', 'off'] },
      num('AGENTARIUM_BUDGET_DAILY', 'limit per calendar day', 0), num('AGENTARIUM_BUDGET_SESSION', 'limit per session', 0),
      num('AGENTARIUM_BUDGET_MONTHLY', 'allowance per billing period', 0), num('AGENTARIUM_BUDGET_WARN', 'percent of a limit for a notice', 80, 1),
      { env: 'AGENTARIUM_BUDGET_PROFILE', about: 'profile for the rest of the day past the warning', default: '' },
      num('AGENTARIUM_BUDGET_RESET_DAY', 'day of the month the allowance resets', 1, 1),
      { env: 'AGENTARIUM_BUDGET_WORKDAYS', about: 'days the monthly allowance is spread over', default: '' },
      { env: 'AGENTARIUM_BUDGET_DAYS_OFF', about: 'dates with no budget', default: '' }],
    switch: 'AGENTARIUM_BUDGET_MODE',
    tables: ['budget_events'],
    hooks: [{ event: 'prompt', run: 'prompt', platforms: CLAUDE, order: 20, pauses: true }],
    load: () => import('./budget.ts'),
  }),
  defineMod({
    id: 'premium', summary: "pauses a Copilot prompt once the month's premium requests are used up",
    settings: [{ env: 'AGENTARIUM_PREMIUM', about: 'block, warn or off', default: 'block', values: ['block', 'warn', 'off'] }],
    tables: ['premium_events'],
    hooks: [{ event: 'prompt', run: 'prompt', platforms: COPILOTS, order: 25, pauses: true }],
    load: () => import('./premium.ts'),
  }),
  defineMod({
    id: 'holdup', name: 'hold-up', summary: 'pauses a prompt that pastes in a huge log, document or file, or asks for the whole repo',
    switch: null,                          // off for pastes still leaves AGENTARIUM_HOLDUP_BROAD for broad asks
    settings: [{ env: 'AGENTARIUM_HOLDUP', about: 'block, warn or off', default: 'block', values: ['block', 'warn', 'off'] },
      num('AGENTARIUM_HOLDUP_MIN_TOKENS', 'speak up from this prompt size', 10_000, 500),
      { env: 'AGENTARIUM_HOLDUP_BROAD', about: 'block, warn or off for a too-broad ask', default: '', values: ['', 'block', 'warn', 'off'] }],
    tables: ['holdup_events'],
    hooks: [{ event: 'prompt', run: 'prompt', platforms: ['claude-code', 'vscode'], order: 30, pauses: true }],
    load: () => import('./holdup.ts'),
  }),
  defineMod({
    id: 'sommelier', summary: 'routes each prompt to the model it needs, net of the hand-off, and learns from what lands',
    settings: [{ env: 'AGENTARIUM_SOMMELIER', about: 'route, block, warn, proxy or off', default: 'route', values: ['route', 'block', 'warn', 'proxy', 'off'] },
      onOff('AGENTARIUM_SOMMELIER_UP', 'also route up to a stronger model'), onOff('AGENTARIUM_SOMMELIER_BUDGET', 'route down harder as a budget runs out'),
      onOff('AGENTARIUM_SOMMELIER_OVERHEAD', 'skip a route the hand-off would eat'), onOff('AGENTARIUM_SOMMELIER_LEARN', 'use what learn wrote'),
      { env: 'AGENTARIUM_SOMMELIER_EVAL', about: 'hash, text or off for missed routes', default: 'hash', values: ['hash', 'text', 'off'] },
      { env: 'AGENTARIUM_ROUTER_TIERS', about: 'the model for each tier', default: '' },
      num('AGENTARIUM_ROUTER_PORT', 'proxy port', 8787, 1), { env: 'AGENTARIUM_ROUTER_UPSTREAM', about: 'where the proxy forwards', default: 'https://api.anthropic.com' },
      { env: 'AGENTARIUM_ROUTER_MODELS', about: 'request model names the proxy routes', default: 'sommelier,auto' },
      { env: 'AGENTARIUM_ROUTER_FALLBACK', about: 'model to retry on when a routed request fails', default: '' },
      num('AGENTARIUM_ROUTER_STICKY_TOKENS', 'context below which the proxy may move down on a warm cache', 20_000)],
    switch: null,                          // ensure and learn run whatever the routing mode; the prompt handler checks it
    tables: ['sommelier_events'],
    hooks: [
      { event: 'session_start', run: 'ensure', platforms: CLAUDE, order: 40 },
      { event: 'prompt', run: 'prompt', platforms: CLAUDE, order: 40, pauses: true },
      { event: 'session_end', run: 'learn', platforms: CLAUDE, order: 60 },
    ],
    load: () => import('./sommelier.ts'),
  }),
  defineMod({
    id: 'haggle', summary: 'quotes each substantial task, agrees a cap and holds the agent to it',
    settings: [{ env: 'AGENTARIUM_HAGGLE', about: 'quote, strict or off', default: 'quote', values: ['quote', 'strict', 'off'] },
      num('AGENTARIUM_HAGGLE_MIN', 'smallest estimate worth a contract', 0.5), num('AGENTARIUM_HAGGLE_CAP_X', 'cap = this x the estimate', 2, 1)],
    dependsOn: ['sommelier'],              // its complexity scorer prices the task
    tables: ['contracts'],
    hooks: [
      { event: 'prompt', run: 'prompt', platforms: CLAUDE, order: 50 },
      { event: 'tool_call', run: 'guard', platforms: CLAUDE, order: 30 },
      { event: 'turn_end', run: 'settle', platforms: CLAUDE, order: 50 },
      { event: 'session_end', run: 'close', platforms: CLAUDE, order: 50 },
    ],
    load: () => import('./haggle.ts'),
  }),
  defineMod({
    id: 'ballast', summary: "flags a new task carrying the last one's context",
    settings: [{ env: 'AGENTARIUM_BALLAST', about: 'warn, block or off', default: 'warn', values: ['warn', 'block', 'off'] },
      num('AGENTARIUM_BALLAST_MIN_TOKENS', 'only above this context', 60_000, 1000)],
    tables: ['ballast_events'],
    hooks: [{ event: 'prompt', run: 'prompt', platforms: CLAUDE, order: 60, pauses: true }],
    load: () => import('./ballast.ts'),
  }),
  defineMod({
    id: 'doggybag', summary: 'packs a resume note before the cache goes cold or the context is compacted',
    settings: [onOff('AGENTARIUM_DOGGYBAG', 'on or off'), num('AGENTARIUM_DOGGYBAG_LEAD', 'seconds before expiry to pack', 60),
      { env: 'AGENTARIUM_DOGGYBAG_DIR', about: 'folder for the notes', default: '.doggybag' },
      { env: 'AGENTARIUM_DOGGYBAG_INJECT', about: 'a new session loads the latest note', default: '1', values: ['1', 'on', 'yes', 'true', '0', 'off', 'no', 'false'] },
      { env: 'AGENTARIUM_DOGGYBAG_COLD', about: 'warn, block or off on a cold prompt', default: 'warn', values: ['warn', 'block', 'off'] },
      num('AGENTARIUM_DOGGYBAG_COLD_MIN_TOKENS', 'only above this context', 20_000), num('AGENTARIUM_DOGGYBAG_MAX_AGE_H', 'hours a note is offered', 24),
      num('AGENTARIUM_DOGGYBAG_KEEP', 'notes kept per folder', 10, 1),
      onOff('AGENTARIUM_DOGGYBAG_SUGGEST', 'offer /clear in the prompt box once a note is packed')],
    tables: ['doggybag_events'],
    hooks: [
      { event: 'session_start', run: 'start', platforms: CLAUDE, order: 10 },
      { event: 'prompt', run: 'prompt', platforms: CLAUDE, order: 70, pauses: true },
      { event: 'prompt', run: 'arm', platforms: ['copilot'], order: 70 },
      { event: 'compact', run: 'compact', platforms: CLAUDE, order: 10 },
      { event: 'turn_end', run: 'arm', platforms: CLAUDE, order: 20 },
      { event: 'session_end', run: 'end', platforms: ['claude-code', 'copilot'], order: 20 },
    ],
    load: () => import('./doggybag.ts'),
  }),
  defineMod({
    id: 'blinkers', summary: 'keeps the agent on the job you asked for: asks before it edits beyond the task',
    settings: [{ env: 'AGENTARIUM_BLINKERS', about: 'ask, block, warn or off', default: 'ask', values: ['ask', 'block', 'warn', 'off'] },
      num('AGENTARIUM_BLINKERS_FILES', 'most files a task may change before it asks', 0)],
    tables: ['blinkers_scope', 'blinkers_touched', 'blinkers_events'],
    hooks: [
      { event: 'prompt', run: 'prompt', platforms: ALL3, order: 80 },
      { event: 'tool_call', run: 'guard', platforms: ALL3, kinds: ['code_edit'], order: 40 },
    ],
    load: () => import('./blinkers.ts'),
  }),
  defineMod({
    id: 'parrot', summary: 'spots instructions you repeat across sessions (hashes only)',
    settings: [{ env: 'AGENTARIUM_PARROT', about: 'warn or off', default: 'warn', values: ['warn', 'off'] },
      num('AGENTARIUM_PARROT_MIN', 'sessions a phrase must recur in', 3, 2, 50)],
    tables: ['parrot_events'],
    hooks: [{ event: 'prompt', run: 'prompt', platforms: CLAUDE, order: 90 }],
    load: () => import('./parrot.ts'),
  }),
  defineMod({
    id: 'diet', summary: 'stops tool calls that would flood the context; learns what your commands print',
    settings: [{ env: 'AGENTARIUM_DIET', about: 'block, warn or off', default: 'block', values: ['block', 'warn', 'off'] },
      num('AGENTARIUM_DIET_MAX_KB', 'files below this size are never blocked', 64, 1), onOff('AGENTARIUM_DIET_LEARN', 'record and use output sizes')],
    tables: ['diet_events', 'diet_sizes'],
    hooks: [
      { event: 'tool_call', run: 'guard', platforms: ALL3, kinds: ['read', 'shell'], order: 10 },
      { event: 'tool_result', run: 'measure', platforms: ['claude-code', 'copilot'], kinds: ['read', 'shell'], order: 20 },
    ],
    load: () => import('./diet.ts'),
  }),
  defineMod({
    id: 'groundhog', summary: 'breaks loops: the same call again and again, a command that keeps failing, an edit undone',
    settings: [{ env: 'AGENTARIUM_GROUNDHOG', about: 'block, interrupt, warn or off', default: 'block', values: ['block', 'interrupt', 'warn', 'off'] },
      num('AGENTARIUM_GROUNDHOG_REPEAT', 'identical calls allowed', 3, 2), num('AGENTARIUM_GROUNDHOG_FAILS', 'failures of one command in a row', 3, 2)],
    tables: ['groundhog_events', 'groundhog_calls'],
    hooks: [{ event: 'tool_call', run: 'guard', platforms: ALL3, order: 20 }],
    load: () => import('./groundhog.ts'),
  }),
  defineMod({
    id: 'cachebuster', name: 'cache-buster', summary: 'catches an edit that would make the prompt cache start again',
    settings: [{ env: 'AGENTARIUM_CACHEBUSTER', about: 'warn, ask, block or off', default: 'warn', values: ['warn', 'ask', 'block', 'off'] },
      num('AGENTARIUM_CACHEBUSTER_MIN_TOKENS', 'stay quiet below this context', 10_000)],
    tables: ['cachebuster_events'],
    hooks: [{ event: 'tool_call', run: 'guard', platforms: CLAUDE, kinds: ['code_edit'], order: 50 }],
    load: () => import('./cachebuster.ts'),
  }),
  defineMod({
    id: 'toomanycooks', name: 'too-many-cooks', summary: 'catches a subagent sent to do work already being done',
    settings: [{ env: 'AGENTARIUM_TOOMANYCOOKS', about: 'warn, ask, block or off', default: 'warn', values: ['warn', 'ask', 'block', 'off'] },
      num('AGENTARIUM_TOOMANYCOOKS_FANOUT', 'subagents in one turn before it speaks up', 5, 1)],
    tables: ['toomanycooks_events', 'toomanycooks_agents'],
    hooks: [
      { event: 'tool_call', run: 'guard', platforms: CLAUDE, match: 'Agent|Task', order: 60 },
      { event: 'subagent_end', run: 'record', platforms: CLAUDE, order: 10 },
    ],
    load: () => import('./toomanycooks.ts'),
  }),
  defineMod({
    id: 'colander', summary: 'strains passing tests, progress bars and install chatter out of a command result',
    settings: [onOff('AGENTARIUM_COLANDER', 'on or off'), num('AGENTARIUM_COLANDER_MAX_LINES', 'lines shown at most, failures aside', 60, 10, 2000),
      { env: 'AGENTARIUM_COLANDER_COMMANDS', about: 'more programs to strain', default: '' }],
    tables: ['colander_events'],
    hooks: [{ event: 'tool_result', run: 'strain', platforms: ['claude-code', 'copilot'], kinds: ['shell'], order: 30,
      requires: ['tool_output_interception'] }],
    load: () => import('./colander.ts'),
  }),
  defineMod({
    id: 'kettle', summary: 'tells you how long the cache stays warm while Claude waits for you',
    settings: [{ env: 'AGENTARIUM_KETTLE', about: 'on, desktop or off', default: 'on', values: ['on', 'desktop', 'off'] },
      num('AGENTARIUM_KETTLE_MIN_TOKENS', 'stay quiet below this context', 20_000)],
    tables: ['kettle_events'],
    hooks: [{ event: 'notification', run: 'notify', platforms: CLAUDE, match: 'idle_prompt|permission_prompt|agent_needs_input', order: 10 }],
    load: () => import('./kettle.ts'),
  }),
  defineMod({
    id: 'statusline', name: 'status line', summary: "the status line, and the band's numbers",
    settings: [{ env: 'AGENTARIUM_STATUSLINE', about: 'auto, ask or off', default: 'auto', values: ['auto', 'ask', 'off'] },
      onOff('AGENTARIUM_BAND', 'the band and pane in the apps')],
    switch: null,
    hooks: [
      // statusline.ts has no mod handlers: its --message and --sync modes run in a process of their own
      { event: 'turn_end', run: 'message', platforms: CLAUDE, order: 30, process: '--message' },
      { event: 'session_start', run: 'sync', platforms: CLAUDE, order: 20, process: '--sync' },
    ],
    load: async () => ({}),
  }),
  defineMod({
    id: 'bangforbuck', name: 'bang-for-buck', summary: 'cost per result: writes the value ledger at every turn end',
    settings: [onOff('AGENTARIUM_BANGFORBUCK', 'on or off')],
    tables: ['ledger', 'outcome_marks'],
    hooks: [
      { event: 'turn_end', run: 'record', platforms: CLAUDE, order: 40 },
      { event: 'session_end', run: 'record', platforms: CLAUDE, order: 30 },
    ],
    load: () => import('./bangforbuck.ts'),
  }),
  defineMod({
    id: 'sherlock', summary: 'agent forensics: the costed waste in a session',
    settings: [onOff('AGENTARIUM_SHERLOCK', 'on or off')],
    tables: ['sherlock_events'],
    hooks: [{ event: 'session_end', run: 'log', platforms: CLAUDE, order: 40 }],
    load: () => import('./sherlock.ts'),
  }),
  defineMod({
    id: 'waistline', summary: 'cost regression: nudges once at session start when spend per result has crept up',
    settings: [onOff('AGENTARIUM_WAISTLINE', 'on or off'), num('AGENTARIUM_WAISTLINE_THRESHOLD', 'percent rise that counts', 15, 1)],
    tables: ['waistline_events'],
    hooks: [{ event: 'session_start', run: 'nudge', platforms: CLAUDE, order: 30 }],
    load: () => import('./waistline.ts'),
  }),
]

/** Settings read by helpers that run only from the command line (no hooks), declared so check() knows them. */
export const TOOL_SETTINGS = [
  num('AGENTARIUM_SPRINGCLEAN_MAX', 'instruction-file tokens before spring-clean flags it', 1500, 1),
  num('AGENTARIUM_WAFFLE_LONG', 'prose tokens that make a reply long', 500, 50),
  num('AGENTARIUM_TASTETEST_TIMEOUT', 'seconds a taste-test run may take', 600, 10),
  { env: 'AGENTARIUM_FISHINGROD', about: 'on, always or off: the lesson after a notice', default: 'on', values: ['on', 'always', 'off'] },
  { env: 'AGENTARIUM_FISHINGROD_TIMES', about: 'times each lesson is told in full', default: '3', number: { min: 0, max: 100 } },
] as const

/** The mod with this id (throws for an unknown one: a typo in a script, not a user error). */
export function mod(id: string): ModDefinition {
  const m = MODS.find((x) => x.id === id)
  if (!m) throw new Error(`no mod ${id} in scripts/mods.ts`)
  return m
}

/** Run one of a mod's own handlers as a hook: what `<id>.ts <run> [source]` does. `own` is the calling
 *  script's exports (a module can't import itself mid-evaluation). Always resolves to 0. */
export const hook = (id: string, run: string, source: string, own: ModModule) => runOwn(MODS, id, run, source, own)

/** Every setting a mod or tool declares. */
export const declaredSettings = () => [...MODS.flatMap((m) => m.settings), ...TOOL_SETTINGS]

/** Which events each platform gets, and which mods run on them, for `controller.ts explain` and the docs. */
export function eventsOn(platform: Platform): Partial<Record<HookEvent, string[]>> {
  const out: Partial<Record<HookEvent, string[]>> = {}
  for (const m of MODS) {
    for (const h of m.hooks) {
      if (h.platforms !== 'all' && !h.platforms.includes(platform)) continue
      ;(out[h.event] ??= []).push(`${m.id}${h.run === h.event || h.run === 'prompt' || h.run === 'guard' ? '' : ` ${h.run}`}`)
    }
  }
  return out
}

function list(json: boolean): number {
  if (json) {
    process.stdout.write(JSON.stringify(MODS.map(({ load: _load, ...m }) => m), null, 2) + '\n')
    return 0
  }
  for (const m of MODS) {
    const subs = m.hooks.map((h) => `${h.event}${h.run !== h.event ? `:${h.run}` : ''} (${h.platforms === 'all' ? 'all' : h.platforms.join(', ')})`)
    process.stdout.write(`${m.name.padEnd(15)} ${m.summary}\n${''.padEnd(16)}${subs.join(' · ')}\n`)
  }
  return 0
}

function check(): number {
  const problems = validate(MODS)
  const settings = checkSettings(declaredSettings())
  for (const p of problems) process.stdout.write(`catalogue: ${p}\n`)
  for (const s of settings) process.stdout.write(`setting:   ${s.env}=${s.value}: ${s.problem}; using ${s.using}\n`)
  if (!problems.length && !settings.length) process.stdout.write(`mods: ${MODS.length} mods, every setting in effect is valid\n`)
  return problems.length || settings.length ? 1 : 0
}

export function main(argv: string[]): number {
  if (argv[0] === 'check') return check()
  return list(argv.includes('--json'))
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2))
