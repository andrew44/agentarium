// claude plugin test .   (the band of hooks/band.tsx; the Node tests (tests/*.test.ts) cover statusline.ts --json)
import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

// What the band reads: its `line` value, answered as the engine's store would, and the clock.
function seed(on: On, values: { line?: unknown, now?: number }) {
  on('state.get', (_, e) => ({ value: { value: e.key === 'line' ? values.line : undefined, version: 1 } }))
  on('clock.now', () => ({ value: (values.now ?? 0) * 1000 }))
}

const BAND = {
  plugin: 'agentarium',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 10 }, view: {},
  },
} as const

const LINE = {
  show: true, model: 'claude-opus-5-5', pct: 79.5, level: 'yellow', gauge: '━━━━━━━━━╸──',
  tokens: '4.1M', cost: '~£1.46', ttl: 300, cold_at: 1_000_120, icons: ['F', 'H', 'E'],
} as const

test('the band shows the status line in the desktop and mobile apps', async ($, on) => {
  seed(on, { line: LINE, now: 1_000_000 })           // 120s of a 300s cache left: half timer
  for (const surface of ['desktop', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /claude-opus-5-5/ }))?.text).toContain('claude-opus-5-5')
    expect((await ui.find({ type: 'Text', text: /80%/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /4\.1M/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /^£1\.46$/ }))).toBeDefined()        // ~: an estimate
    expect((await ui.find({ type: 'Text', text: /spent · est\./ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /^02:00$/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /cache cooling/ }))).toBeDefined()
    expect(await ui.findAll({ type: 'Svg' })).toHaveLength(4)               // the mark, the context bar, the cache ring, the health dot
    expect((await ui.find({ type: 'Text', text: /^worth a look$/ }))).toBeDefined()   // 80% context: amber
    await ui.unmount()
  }
})

test('the terminal keeps the CLI status line: no band there', async ($, on) => {
  seed(on, { line: LINE, now: 1_000_000 })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /claude-opus-5-5/ })).toBeUndefined()
  await ui.unmount()
})

test('no band before the numbers arrive', async ($, on) => {
  seed(on, {})
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /context/ })).toBeUndefined()
  await ui.unmount()
})

test('no band when it is turned off (--band-off)', async ($, on) => {
  seed(on, { line: { show: false }, now: 1_000_000 })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /context/ })).toBeUndefined()
  await ui.unmount()
})

test('a survey takes the band', async ($, on) => {
  seed(on, { line: LINE, now: 1_000_000 })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop', props: { ...BAND.props, hasSurvey: true } })
  expect(await ui.find({ type: 'Text', text: /context/ })).toBeUndefined()
  await ui.unmount()
})

test('a cold cache reads 00:00, cache cold', async ($, on) => {
  seed(on, { line: { ...LINE, cold_at: 999_000 }, now: 1_000_000 })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^00:00$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /cache cold/ })).toBeDefined()
  await ui.unmount()
})

test('nothing cached yet reads --:--', async ($, on) => {
  seed(on, { line: { ...LINE, cold_at: null }, now: 1_000_000 })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /--:--/ })).toBeDefined()
  await ui.unmount()
})

// The engine beneath the band's timer and refresh: a session on `surfaces`, statusline.ts
// answering `stdout`. Records each run and each status line.
type Run = { argv: readonly string[], stdin?: string }
type Ran = { exitCode?: number, stdout?: string, stderr?: string }
function engine(on: On, surfaces: ('terminal' | 'desktop' | 'vscode' | 'mobile')[], stdout: string,
  opts: { platform?: string, run?: (argv: readonly string[]) => Ran | void, state?: boolean } = {}) {
  const runs: Run[] = []
  const status: (string | undefined)[] = []
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.surfaces', () => ({ value: surfaces }))
  on('session.id', () => ({ value: 's1' }))
  on('session.info', () => ({ value: { transcriptPath: '/t/s1.jsonl', platform: opts.platform } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [],
    context: { tokens: 159_000, window: 200_000, percent: 79.5 }, cost: { usd: 1.92 } } }))
  on('process.hookEnv', () => ({ value: {} }))
  on('process.run', (_, e) => {
    runs.push({ argv: e.argv, stdin: e.init?.stdin })
    const ran = opts.run?.(e.argv)                  // throws: the command couldn't start
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false, ...ran } }
  })
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: 1, isLink: false } }))
  on('ui.status', (_, e) => { status.push(e.text); return { value: undefined } })
  return { runs, status }
}

test('VS Code gets it as the status line, fed the same figures as the terminal', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 * 1000 })
  const { runs, status } = engine(on, ['vscode'], JSON.stringify(LINE))

  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  await clock.advance(1000)

  expect(runs[0]?.argv.slice(-3)).toEqual(['--json', '--band', 's1'])
  const payload = JSON.parse(runs[0]?.stdin ?? '{}')
  expect(payload.cost).toEqual({ total_cost_usd: 1.92 })
  expect(payload.context_window.used_percentage).toBe(79.5)
  expect(payload.transcript_path).toBe('/t/s1.jsonl')
  expect(status.at(-1)).toBe('✦ claude-opus-5-5  ·  ━━━━━━━━━╸── 80% ctx  ·  4.1M tok  ·  ~£1.46  ·  H 01:59 cache')
})

test('in the terminal alone the timer does nothing: the CLI status line has it', async ($, on) => {
  const clock = mock.clock(on, { now: 0 })
  const { runs, status } = engine(on, ['terminal'], '{"show":false}')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(10_000)
  const reads = runs.filter(r => r.argv.includes('statusline.ts'))
  expect(reads.length).toBe(1)                    // the session.start read, nothing per tick
  expect(reads[0]?.argv).not.toContain('--band')  // and the after-reply message isn't silenced
  expect(status).toEqual([])
})

const GIT_BASH = 'C:/Program Files/Git/bin/bash.exe'
const WSL = { exitCode: 127, stdout: '', stderr: '/bin/bash: C:Usersmeplugins/scripts/run.sh: No such file or directory' }

test('on Windows the band runs the script through Git Bash, before any bash on the PATH (WSL)', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 * 1000 })
  mock.env(on, {})
  const { runs } = engine(on, ['desktop'], JSON.stringify(LINE), { platform: 'windows',
    run: argv => (argv[0] === 'bash' ? WSL : undefined) })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1000)

  expect(runs[0]?.argv[0]).toBe(GIT_BASH)
  expect(runs.some(r => r.argv[0] === 'bash')).toBe(false)
  expect(runs[0]?.argv[1]).toMatch(/^[^\\]*\/scripts\/run\.sh$/)    // forward slashes only
})

test('on Windows the Git Bash Claude Code is told to use comes first', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 * 1000 })
  mock.env(on, { CLAUDE_CODE_GIT_BASH_PATH: 'D:\\Tools\\Git\\bin\\bash.exe' })
  const { runs } = engine(on, ['desktop'], JSON.stringify(LINE), { platform: 'windows' })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1000)

  expect(runs[0]?.argv[0]).toBe('D:/Tools/Git/bin/bash.exe')
})

test('a shell that starts but cannot find run.sh (exit 127) is passed over, not kept', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 * 1000 })
  mock.env(on, {})
  const { runs } = engine(on, ['desktop'], JSON.stringify(LINE), { platform: 'windows',
    run: argv => {
      if (argv[0]?.endsWith('bash.exe')) throw new Error(`spawn ${argv[0]} ENOENT`)  // no Git Bash
      return argv[0] === 'sh' ? WSL : undefined
    } })
  let stored: unknown
  on('state.get', () => ({ value: { value: stored, version: 1 } }))
  on('state.set', (_, e) => { stored = e.value; return { value: { isSet: true, version: 2 } } })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1000)

  expect(runs.slice(-2).map(r => r.argv[0])).toEqual(['sh', 'bash'])
  expect(stored).toMatchObject({ model: 'claude-opus-5-5', tokens: '4.1M' })        // bash's numbers
})

test('with only WSL bash, the band says why, after trying Git Bash', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 * 1000 })
  mock.env(on, {})
  const { runs } = engine(on, ['desktop'], JSON.stringify(LINE), { platform: 'windows',
    run: argv => {
      if (argv[0] !== 'bash') throw new Error(`spawn ${argv[0]} ENOENT`)
      return WSL
    } })
  const logs: string[] = []
  on('ui.log', (_, e) => { if (e.to !== 'debug') logs.push(e.text); return { value: undefined } })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1000)

  expect(logs.length).toBe(1)
  expect(logs[0]).toContain('exit 127')
  expect(logs[0]).toContain('No such file or directory')
  expect(runs.map(r => r.argv[0])).toEqual([GIT_BASH, 'C:/Program Files (x86)/Git/bin/bash.exe', 'sh', 'bash'])
})

test('when statusline.ts gives nothing (no Node.js), the band draws the engine figures and says why', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 * 1000 })
  engine(on, ['desktop'], '')
  let stored: unknown
  on('state.get', () => ({ value: { value: stored, version: 1 } }))
  on('state.set', (_, e) => { stored = e.value; return { value: undefined } })
  const logs: string[] = []
  on('ui.log', (_, e) => { if (e.to !== 'debug') logs.push(e.text); return { value: undefined } })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1000)

  expect(stored).toMatchObject({ show: true, model: 'claude-opus-5-5', pct: 79.5, tokens: '159.0k', cost: '~$1.92' })
  expect(logs.length).toBe(1)
  expect(logs[0]).toContain('statusline.ts gave no numbers')
})

// The outlook: the band looks forward. What's coming, what's left, what's at risk, what to do.
const OUTLOOK = {
  step: '£0.05', forecast: '£0.58', steps: 10, at_risk: '£0.71', cold: false,
  budget: { kind: 'daily', left: '£1.20', limit: '£5.00', used_pct: 76, steps_left: 24, over: false },
  tip: { action: '/compact', saves: '£0.31', why: '80% of the context is re-read at every step', kind: 'compact' },
} as const

test('the outlook row: forecast, budget left, cache risk and the saving to make', async ($, on) => {
  seed(on, { line: { ...LINE, outlook: OUTLOOK }, now: 1_000_000 })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^£0\.58$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /next 10 steps · forecast/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^£1\.20 left$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /budget today · ~24 steps/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^£0\.71$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /at risk if the cache goes cold/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\/compact/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /saves ~£0\.31/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /re-read at every step/ })).toBeDefined()
  await ui.unmount()
})

test('a cold cache turns the risk into the cost of the next prompt', async ($, on) => {
  seed(on, { line: { ...LINE, cold_at: 999_000, outlook: { ...OUTLOOK, cold: true,
    tip: { action: '/clear', saves: '£0.90', why: 'the cache is cold', kind: 'clear' } } }, now: 1_000_000 })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^\+£0\.71$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /cache cold · next prompt/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\/clear/ })).toBeDefined()
  await ui.unmount()
})

test('a keep-it-warm tip names the time left; once cold it is dropped', async ($, on) => {
  const warm = { ...OUTLOOK, tip: { action: 'reply before the cache goes cold', saves: '£0.71', why: 'a cold cache re-writes 159k tokens', kind: 'warm' } }
  seed(on, { line: { ...LINE, outlook: warm }, now: 1_000_000 })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /reply within 02:00/ })).toBeDefined()
  await ui.unmount()
})

test('an overspent budget says so', async ($, on) => {
  seed(on, { line: { ...LINE, outlook: { ...OUTLOOK, budget: { ...OUTLOOK.budget, left: '£0.00', used_pct: 104, steps_left: 0, over: true } } }, now: 1_000_000 })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^£5\.00 spent$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /budget today · over/ })).toBeDefined()
  await ui.unmount()
})

test('VS Code gets the outlook on its status line too', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 * 1000 })
  const { status } = engine(on, ['vscode'], JSON.stringify({ ...LINE, outlook: OUTLOOK }))
  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  await clock.advance(1000)
  expect(status.at(-1)).toContain('next 10 ~£0.58  ·  £1.20 left  ·  → /compact saves ~£0.31')
})
