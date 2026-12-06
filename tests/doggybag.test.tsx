// claude plugin test .   (doggybag's suggestion in the prompt box, hooks/doggybag.ts; the Node tests
// (tests/scripts.test.ts) cover the `suggest` doggybag.ts writes and `doggybag.ts where`)
import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const NOW = 1_000_000                       // seconds
const note = (sid: string) => `/p/.doggybag/${sid}.json`

// A session in the terminal with the band quiet ({"show":false}) and doggybag.ts answering `where`
// with the session's note metadata. `pack` writes one; `clear` starts a new session id, as /clear does.
// Records each suggestion and each script run.
function engine(on: On, opts: { surfaces?: ('terminal' | 'desktop')[], where?: (sid: string) => string } = {}) {
  const files = new Map<string, { text: string, mtimeMs: number }>()
  const suggested: string[] = []
  const runs: string[][] = []
  let sid = 's1'
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.surfaces', () => ({ value: opts.surfaces ?? ['terminal'] }))
  on('session.id', () => ({ value: sid }))
  on('session.cwd', () => ({ value: '/p' }))
  on('session.info', () => ({ value: { transcriptPath: `/t/${sid}.jsonl`, platform: 'linux' } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [],
    context: { tokens: 159_000, window: 200_000, percent: 79.5 }, cost: { usd: 1.92 } } }))
  on('process.hookEnv', () => ({ value: {} }))
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    const asked = JSON.parse(e.init?.stdin || '{}').session_id as string
    const stdout = e.argv.includes('where') ? (opts.where ?? (s => JSON.stringify({ meta: note(s) })))(asked) : '{"show":false}'
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.stat', (_, e) => {
    const f = files.get(e.path)
    if (!f) throw new Error(`ENOENT: ${e.path}`)
    return { value: { kind: 'file', size: f.text.length, mtimeMs: f.mtimeMs, isLink: false } }
  })
  on('fs.read', (_, e) => {
    const f = files.get(e.path)
    if (!f) throw new Error(`ENOENT: ${e.path}`)
    return { value: f.text }
  })
  on('prompt.suggest', (_, e) => {
    suggested.push(e.text)
    return { isShown: true }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('ui.log', () => ({ value: undefined }))
  const pack = (written: number, suggest: string | null = '/clear', of = sid) =>
    files.set(note(of), { text: JSON.stringify({ session_id: of, reason: 'cache-expiring', written, suggest }), mtimeMs: written * 1000 })
  return { suggested, runs, pack, clear: (next: string) => { sid = next } }
}

const SESSION = { cwd: '/p', surface: 'terminal', isInteractive: true } as const

const TURN = { answer: 'Done.', durationMs: 1000, isAborted: false, turnId: 't1', reason: 'answer' } as const

test('once a note is packed, the prompt box offers /clear, once', async ($, on) => {
  const clock = mock.clock(on, { now: NOW * 1000 })
  const { suggested, pack } = engine(on)
  await $.session.start(SESSION)
  await clock.advance(5000)                         // asks doggybag.ts where this session's notes go
  pack(NOW + 6, null)                               // a note with nothing to offer (packed for compaction)
  await clock.advance(5000)
  expect(suggested).toEqual([])
  pack(NOW + 240)                                   // the cache is about to go cold
  await clock.advance(60_000)
  expect(suggested).toEqual(['/clear'])
})

test('a note packed before the last turn ended is not offered: the cache is warm again', async ($, on) => {
  const clock = mock.clock(on, { now: NOW * 1000 })
  const { suggested, pack } = engine(on)
  await $.session.start(SESSION)
  await clock.advance(5000)
  pack(NOW + 6)                                     // a cold prompt packs one as its turn starts
  await clock.advance(2000)
  await $.turn.complete(TURN)                       // and that turn re-writes the cache
  await clock.advance(30_000)
  expect(suggested).toEqual([])
})

test('after /clear it watches the new session, not the old one', async ($, on) => {
  const clock = mock.clock(on, { now: NOW * 1000 })
  const { suggested, runs, pack, clear } = engine(on)
  await $.session.start(SESSION)
  await clock.advance(5000)
  clear('s2')
  await clock.advance(5000)                         // a new session id: ask again
  expect(runs.filter(r => r.includes('where')).length).toBe(2)
  pack(NOW + 20, '/clear', 's1')                    // the old session's watcher, too late
  await clock.advance(5000)
  expect(suggested).toEqual([])
  pack(NOW + 300, '/clear', 's2')
  await clock.advance(5000)
  expect(suggested).toEqual(['/clear'])
})

test('a note from before the session started (claude --resume) is not offered', async ($, on) => {
  const clock = mock.clock(on, { now: NOW * 1000 })
  const { suggested, pack } = engine(on)
  pack(NOW - 3600)
  await $.session.start(SESSION)
  await clock.advance(30_000)
  expect(suggested).toEqual([])
})

test('doggybag off: nothing to watch, and it is asked once, not every 5s', async ($, on) => {
  const clock = mock.clock(on, { now: NOW * 1000 })
  const off = engine(on, { where: () => '' })       // AGENTARIUM_DOGGYBAG=off: `where` prints nothing
  await $.session.start(SESSION)
  await clock.advance(5000)
  off.pack(NOW + 60)
  await clock.advance(30_000)
  expect(off.suggested).toEqual([])
  expect(off.runs.filter(r => r.includes('where')).length).toBe(1)
})

test('claude -p (no prompt box): doggybag.ts is never run', async ($, on) => {
  const clock = mock.clock(on, { now: NOW * 1000 })
  const { runs } = engine(on, { surfaces: [] })
  await $.session.start({ cwd: '/p', surface: null, isInteractive: false })
  await clock.advance(30_000)
  expect(runs.filter(r => r.includes('where'))).toEqual([])
})
