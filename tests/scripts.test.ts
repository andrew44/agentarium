/** The standalone scripts: coach, dashboard, doggybag, status line, sommelier, the CLI and launchers. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, test } from 'node:test'

import { assistant, fakeClaude, ROOT, runScript, SCRIPTS, USAGE, useTemp, user, withEnv, writeTranscript, type Env, type TempEnv } from './helpers.ts'

import { bundle } from '../scripts/bundle.ts'
import * as dashboard from '../scripts/dashboard.ts'
import * as doggybag from '../scripts/doggybag.ts'
import * as sommelier from '../scripts/sommelier.ts'
import * as statusline from '../scripts/statusline.ts'
import * as store from '../agentarium/engine/store.ts'
import { VERSION } from '../agentarium/index.ts'
import { today } from '../agentarium/util.ts'

const POSIX = process.platform !== 'win32'

describe('modules', () => {
  test('every module loads on its own (no import cycles)', () => {
    const dir = join(ROOT, 'agentarium')
    const mods = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))
    assert.ok(mods.length > 10)
    for (const m of mods) {
      const url = pathToFileURL(join(dir, m)).href
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], { encoding: 'utf8', timeout: 30_000 })
      assert.equal(r.status, 0, `${m}: ${r.stderr}`)
      assert.equal(r.stderr, '', `${m} printed a warning`)
    }
  })

  test('no Python is left', () => {
    const skip = new Set(['node_modules', '.git'])
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      skip.has(e.name) ? [] : e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)])
    assert.deepEqual(walk(ROOT).filter((f) => f.endsWith('.py')).map((f) => relative(ROOT, f)), [])
  })
})

describe('coach', () => {
  test('runs and scores topics', (c) => {
    const t = useTemp(c)
    const path = writeTranscript(t.home, 'cf', [
      user('write a python function and add unit tests for the api'), assistant('m1'),
      user('implement a new endpoint class in the service and refactor the code'), assistant('m2'),
      user('why is p99 latency up in grafana? check the loki logs'), assistant('m3'),
      user('check the grafana dashboard metrics and alerts'), assistant('m4'),
    ])
    const r = runScript('coach.ts', ['--transcript', path, '--json'], { env: t.env() })
    assert.equal(r.status, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.equal(out.prompts, 4)
    assert.deepEqual(out.prompt_stats.leaning, { capex: 2, opex: 2 })
    assert.ok(out.flags.includes('mixed_topics_in_one_session'))
  })
})

describe('dashboard', () => {
  test('demo seed and build', (c) => {
    const t = useTemp(c)
    dashboard.seedDemo(t.db)
    const data = dashboard.build(t.db, 30)
    assert.equal(data.empty, false)
    assert.equal(data.daily.length, 30)
    assert.ok(Object.values(data.totals).reduce((a: number, v: any) => a + v.sessions, 0) > 0)
  })

  test('a path under the home folder is shown as ~/..., anything else as it is', () => {
    const home = join(sep, 'home', 'ada')
    assert.equal(dashboard.tilde(join(home, '.agentarium', 'till.db'), home), join('~', '.agentarium', 'till.db'))
    assert.equal(dashboard.tilde(join(sep, 'home', 'adam', 'till.db'), home), join(sep, 'home', 'adam', 'till.db'))   // not a prefix match
    assert.equal(dashboard.tilde(join(sep, 'srv', 'till.db'), home), join(sep, 'srv', 'till.db'))
  })

  test('the demo shows spend and what agentarium did', (c) => {
    const t = useTemp(c)
    dashboard.seedDemo(t.db)
    const data = dashboard.build(t.db, 30)
    const sum = (xs: any[]) => xs.reduce((a, v) => a + v.spend, 0)
    assert.ok(data.spend_usd > 0)
    assert.ok(Math.abs(sum(Object.values(data.totals)) - data.spend_usd) < 1e-6)
    assert.ok(Math.abs(sum(data.daily.flatMap((d: any) => ['opex', 'capex', 'mixed', 'unknown'].map((k) => d[k]))) - data.spend_usd) < 1e-6)
    assert.ok(['GBP', 'USD', 'EUR'].includes(data.money.code))
    assert.ok(data.activity.saved_usd > 0 && data.activity.stepped_in > 0)
    assert.equal(data.activity.helpers[0].helper, 'sommelier')
    assert.ok(data.recent.some((r: any) => r.source === 'claude-code' && r.spend > 0))
    assert.ok(data.recent.filter((r: any) => r.source === 'copilot').every((r: any) => r.spend === 0), 'premium requests are never priced')
  })

  test('spend lands on the day it was spent, in the display currency', async (c) => {
    const t = useTemp(c)
    const day = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return d }
    const db = store.connect(t.db)
    db.run("INSERT INTO sessions(session_id, source, cwd, label, first_seen) VALUES('a', 'claude-code', '/w/app', 'capex', ?)", `${today(day(5))}T10:00:00+0000`)
    db.run("INSERT INTO sessions(session_id, source, cwd, label, first_seen) VALUES('b', 'copilot', '/w/app', 'opex', ?)", `${today(day(1))}T10:00:00+0000`)
    db.run('INSERT INTO cost_events(session_id, ts, day, usd) VALUES(?,?,?,?)', 'a', '', today(day(5)), 1)
    db.run('INSERT INTO cost_events(session_id, ts, day, usd) VALUES(?,?,?,?)', 'a', '', today(), 0.5)
    db.close()
    const data = await withEnv({ AGENTARIUM_CURRENCY: 'USD' }, () => dashboard.build(t.db, 30))
    assert.deepEqual(data.money, { code: 'USD', symbol: '$', rate: 1 })
    assert.equal(data.spend_usd, 1.5)
    assert.deepEqual([data.totals.capex.spend, data.totals.opex.spend], [1.5, 0])
    assert.equal(data.daily.at(-1).capex.spend, 0.5)
    assert.equal(data.projects.find((p: any) => p.cwd === '/w/app').by.capex.spend, 1.5)
    // a session that started before the window still shows what it spent inside it
    const week = dashboard.build(t.db, 3)
    assert.equal(week.spend_usd, 0.5)
    assert.equal(week.empty, false)
  })

  test('all time with undated rows only', (c) => {
    const t = useTemp(c)
    const db = store.connect(t.db)
    db.run("INSERT INTO sessions(session_id, label) VALUES('x', 'opex')")
    db.close()
    const data = dashboard.build(t.db, 0)
    assert.equal(data.totals.opex.sessions, 1)
    assert.deepEqual(data.daily, [])
  })

  test('a missing db', (c) => {
    const t = useTemp(c)
    assert.equal(dashboard.build(join(t.home, 'nope.db'), 30).reason, 'no-database')
  })

  test('serves the page and the data', async (c) => {
    const t = useTemp(c)
    dashboard.seedDemo(t.db)
    const srv = await new Promise<Server>((resolve) => {
      const s = dashboard.serve(t.db, 0, () => resolve(s))
    })
    c.after(() => srv.close())
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
    assert.ok((await (await fetch(base + '/')).text()).includes('<html'))
    const data = await (await fetch(base + '/api/data?days=7')).json() as any
    assert.equal(data.daily.length, 7)
    assert.equal((await fetch(base + '/nope')).status, 404)
    // both pages name the icon, and a browser that asks for /favicon.ico by habit gets it too
    assert.ok((await (await fetch(base + '/copilot')).text()).includes('href="/favicon.svg"'))
    for (const path of ['/favicon.svg', '/favicon.ico']) {
      const icon = await fetch(base + path)
      assert.equal(icon.status, 200)
      assert.equal(icon.headers.get('content-type'), 'image/svg+xml')
      assert.ok((await icon.text()).startsWith('<svg'))
    }
    // a page that points its own host name at this machine (DNS rebinding) gets nothing
    const status = (host: string) => new Promise<number>((resolve, reject) => {
      const { port } = srv.address() as AddressInfo
      request({ host: '127.0.0.1', port, path: '/api/data', headers: { host } }, (r) => {
        r.resume()
        resolve(r.statusCode ?? 0)
      }).on('error', reject).end()
    })
    assert.equal(await status('attacker.example:80'), 403)
    assert.equal(await status(`localhost:${(srv.address() as AddressInfo).port}`), 200)
  })
})

describe('doggybag', () => {
  function setup(c: Parameters<typeof useTemp>[0]) {
    const t = useTemp(c)
    const cwd = t.mkdir('proj')
    const meta = (extra: object = {}) => {
      const d = doggybag.bagDir(cwd, true)
      writeFileSync(join(d, 'old.md'), '# Doggybag')
      writeFileSync(join(d, 'old.json'), JSON.stringify({ session_id: 'old', cwd, written: Date.now() / 1000, path: join(d, 'old.md'), ...extra }))
    }
    const transcript = (ts: string) => {
      const rec = assistant('m1', [['Edit', { file_path: '/w/login.py' }]], { ...USAGE, cache_read_input_tokens: 50000 })
      rec.timestamp = ts
      return writeTranscript(t.home, 'sess', [user('add a login page'), rec])
    }
    return { t, cwd, meta, transcript }
  }

  test('the folder is inside the project and ignores itself', (c) => {
    const { cwd } = setup(c)
    const d = doggybag.bagDir(cwd, true)
    assert.equal(d, join(cwd, '.doggybag'))
    assert.ok(readFileSync(join(d, '.gitignore'), 'utf8').includes('*'))
  })

  test('pack writes the session file and latest.md', (c) => {
    const { cwd, transcript } = setup(c)
    const path = transcript('2026-01-01T00:00:00Z')
    const m = doggybag.pack({ session_id: 'sess', cwd, transcript_path: path }, 'claude-code', 'manual')!
    const d = join(cwd, '.doggybag')
    assert.equal(m.path, join(d, 'sess.md'))
    assert.ok(readFileSync(join(d, 'latest.md'), 'utf8').startsWith('# Doggybag: session sess'))
    assert.ok(readFileSync(join(d, 'sess.md'), 'utf8').includes('.doggybag/latest.md'))
  })

  test('keeping no doggybags still keeps the one just packed', (c) => {
    const { cwd, meta, transcript } = setup(c)
    meta()
    utimesSync(join(cwd, '.doggybag', 'old.md'), 1_700_000_000, 1_700_000_000)
    return withEnv({ AGENTARIUM_DOGGYBAG_KEEP: '0' }, () => {
      const m = doggybag.pack({ session_id: 'sess', cwd, transcript_path: transcript('2026-01-01T00:00:00Z') }, 'claude-code', 'manual')!
      assert.ok(existsSync(m.path) && existsSync(m.path.replace(/\.md$/, '.json')))
      assert.ok(!existsSync(join(cwd, '.doggybag', 'old.md')), 'the older one goes')
    })
  })

  test('start injects the latest doggybag by default', (c) => {
    const { cwd, meta } = setup(c)
    meta({ handoff_tokens: 900, ctx_tokens: 150000 })
    const out = doggybag.start({ session_id: 'new', cwd, source: 'clear' })!
    assert.ok(out.systemMessage.includes('about 900 tokens vs 150,000'))
    assert.ok(out.hookSpecificOutput.additionalContext.includes('# Doggybag'))
  })

  test('start can just say it exists', (c) => {
    const { cwd, meta } = setup(c)
    meta()
    return withEnv({ AGENTARIUM_DOGGYBAG_INJECT: '0' }, () => {
      const out = doggybag.start({ session_id: 'new', cwd, source: 'startup' })!
      assert.ok(out.systemMessage.includes('about ? tokens vs ?'))
      assert.ok(!('hookSpecificOutput' in out))
    })
  })

  test('a cold prompt packs and warns', (c) => {
    const { cwd, transcript } = setup(c)
    const path = transcript('2020-01-01T00:00:00Z')                    // cache long expired
    return withEnv({ AGENTARIUM_DOGGYBAG_COLD_MIN_TOKENS: '0' }, () => {
      const out = doggybag.prompt({ session_id: 'sess', cwd, transcript_path: path, prompt: 'carry on' }, 'claude-code')!
      assert.ok(out.systemMessage.includes('went cold'))
      assert.ok(existsSync(join(cwd, '.doggybag', 'latest.md')))
    })
  })

  test('a cold prompt is paused once in block mode', (c) => {
    const { cwd, transcript } = setup(c)
    const d = { session_id: 'sess', cwd, transcript_path: transcript('2020-01-01T00:00:00Z'), prompt: 'carry on' }
    return withEnv({ AGENTARIUM_DOGGYBAG_COLD_MIN_TOKENS: '0', AGENTARIUM_DOGGYBAG_COLD: 'block' }, () => {
      assert.equal(doggybag.prompt(d, 'claude-code')!.decision, 'block')
      assert.ok(!('decision' in doggybag.prompt(d, 'claude-code')!))
    })
  })

  test('a warm prompt is silent', (c) => {
    const { cwd, transcript } = setup(c)
    const path = transcript(new Date().toISOString())
    assert.equal(doggybag.prompt({ session_id: 'sess', cwd, transcript_path: path, prompt: 'carry on' }, 'claude-code'), null)
  })

  test('Copilot prefers its own session transcript', (c) => {
    const { t } = setup(c)
    const root = t.mkdir('session-state')
    let when = Date.now() / 1000 - 100
    for (const sid of ['mine', 'other']) {                          // "other" is newer
      mkdirSync(join(root, sid))
      writeFileSync(join(root, sid, 'events.jsonl'), '{}\n')
      utimesSync(join(root, sid, 'events.jsonl'), when, when)
      when += 50
    }
    assert.ok(doggybag.resolveTranscript({ sessionId: 'mine', transcript_path: root }, 'copilot')!.includes(`${sep}mine${sep}`))
    assert.ok(doggybag.resolveTranscript({ transcript_path: root }, 'copilot')!.includes(`${sep}other${sep}`))
  })

  test("Copilot's session is looked up by its id, not by walking every session", (c) => {
    const { t } = setup(c)
    const root = t.mkdir('.copilot', 'session-state')
    mkdirSync(join(root, 'new'))
    writeFileSync(join(root, 'new', 'events.jsonl'), '{}\n')
    writeFileSync(join(root, 'old.jsonl'), '{}\n')                    // the layout older versions wrote
    return withEnv({ COPILOT_HOME: join(t.home, '.copilot') }, () => {
      assert.equal(doggybag.resolveTranscript({ sessionId: 'new' }, 'copilot'), join(root, 'new', 'events.jsonl'))
      assert.equal(doggybag.resolveTranscript({ sessionId: 'old' }, 'copilot'), join(root, 'old.jsonl'))
      // no file for this session yet: nothing, rather than another session's transcript
      assert.equal(doggybag.resolveTranscript({ sessionId: 'unwritten' }, 'copilot'), null)
      assert.equal(doggybag.resolveTranscript({ sessionId: '../new' }, 'copilot'), null)          // never a path outside it
    })
  })

  test('digest', (c) => {
    const { t } = setup(c)
    const path = writeTranscript(t.home, 'h', [user('add a login page'),
      assistant('m1', [['Edit', { file_path: '/w/login.py' }], ['Bash', { command: 'pytest -q' }]])])
    const r = doggybag.digest(path)
    assert.deepEqual([r.prompts, r.files, r.cmds], [['add a login page'], ['/w/login.py'], ['pytest -q']])
  })

  test('digest skips tool results unread, and only them', (c) => {
    const { t } = setup(c)
    const result = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'npm ERR! '.repeat(500) }] } }
    const path = writeTranscript(t.home, 'h', [user('why does "type":"tool_result" show up in the log?'),
      assistant('m1', [['Bash', { command: 'npm test' }]]), result, user('now fix it'), result])
    assert.deepEqual(doggybag.digest(path).prompts, ['why does "type":"tool_result" show up in the log?', 'now fix it'])
  })

  test('the branch comes from one git status', () => {
    assert.equal(doggybag.branchName('## main...origin/main [ahead 1]', ''), 'main')
    assert.equal(doggybag.branchName('## feature/x', ''), 'feature/x')
    assert.equal(doggybag.branchName('## No commits yet on trunk', ''), 'trunk')
    assert.equal(doggybag.branchName('## HEAD (no branch)', 'abc1234 fix the login'), 'abc1234')
    assert.equal(doggybag.branchName('', ''), '')                    // not a repository
  })

  test('the note has the git state', (c) => {
    const { cwd, transcript } = setup(c)
    const g = (...a: string[]) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' })
    if (g('init', '-q', '-b', 'trunk').status !== 0) return
    writeFileSync(join(cwd, 'a.txt'), 'a')
    g('add', 'a.txt')
    g('commit', '-qm', 'first commit')
    writeFileSync(join(cwd, 'b.txt'), 'b')
    const m = doggybag.pack({ session_id: 'sess', cwd, transcript_path: transcript('2026-01-01T00:00:00Z') }, 'claude-code', 'manual')!
    const note = readFileSync(m.path, 'utf8')
    assert.ok(note.includes('- branch `trunk`, 1 uncommitted change(s)\n  - `?? b.txt`'), note)   // .doggybag/ ignores itself
    assert.ok(/- recent: `[0-9a-f]+ first commit`/.test(note))
  })

  test('a packed note says what to offer next: /clear, unless it is no use', async () => {
    assert.equal(doggybag.suggestion('cache-expiring', 50_000), '/clear')
    assert.equal(doggybag.suggestion('cache-expired', 50_000), '/clear')
    assert.equal(doggybag.suggestion('manual', 10), '/clear')                   // asked for: whatever its size
    assert.equal(doggybag.suggestion('cache-expiring', 19_999), null)           // too small to be worth leaving
    for (const reason of ['compact', 'auto-compact', 'session-end']) assert.equal(doggybag.suggestion(reason, 50_000), null)
    await withEnv({ AGENTARIUM_DOGGYBAG_COLD_MIN_TOKENS: '0' }, () => assert.equal(doggybag.suggestion('cache-expiring', 10), '/clear'))
    await withEnv({ AGENTARIUM_DOGGYBAG_SUGGEST: 'off' }, () => assert.equal(doggybag.suggestion('manual', 50_000), null))
  })

  test('the metadata carries the suggestion, where `where` says it is', (c) => {
    const { t, cwd, transcript } = setup(c)
    const path = transcript('2026-01-01T00:00:00Z')
    const m = doggybag.pack({ session_id: 'sess', cwd, transcript_path: path }, 'claude-code', 'cache-expiring')!
    const metaPath = m.path.replace(/\.md$/, '.json')
    assert.equal(JSON.parse(readFileSync(metaPath, 'utf8')).suggest, '/clear')   // 50,110 tokens of context
    const where = (env: Env) => runScript('doggybag.ts', ['where'], { env, input: JSON.stringify({ session_id: 'sess', cwd }) })
    const p = where(t.env())
    assert.deepEqual([p.status, p.stderr], [0, ''])
    assert.equal(JSON.parse(p.stdout).meta, metaPath)
    assert.equal(where(t.env({ AGENTARIUM_DOGGYBAG: 'off' })).stdout, '')      // nothing to watch
  })

  test('session end packs in the background, and before answering on /clear', async (c) => {
    const { cwd, transcript } = setup(c)
    const path = transcript('2026-01-01T00:00:00Z')
    const note = join(cwd, '.doggybag', 'sess.md')
    doggybag.end({ session_id: 'sess', cwd, transcript_path: path, reason: 'clear' }, 'claude-code')
    assert.ok(existsSync(note), '/clear: the next session reads it straight away')
    unlinkSync(note)
    unlinkSync(note.replace(/\.md$/, '.json'))
    doggybag.end({ session_id: 'sess', cwd, transcript_path: path, reason: 'prompt_input_exit' }, 'claude-code')
    for (let i = 0; i < 100 && !existsSync(note.replace(/\.md$/, '.json')); i++) await new Promise((r) => setTimeout(r, 100))
    assert.ok(existsSync(note), 'packed by the background watcher')
    for (let i = 0; i < 20 && existsSync(join(cwd, '.doggybag', 'sess.job')); i++) await new Promise((r) => setTimeout(r, 100))
    assert.ok(!existsSync(join(cwd, '.doggybag', 'sess.job')), 'the watcher tidies its job away')
    // already packed for the latest activity: nothing to start
    doggybag.end({ session_id: 'sess', cwd, transcript_path: path, reason: 'other' }, 'claude-code')
    assert.ok(!existsSync(join(cwd, '.doggybag', 'sess.job')))
  })

  test('the hook commands run quietly', (c) => {
    const { t, cwd, transcript } = setup(c)
    const path = transcript('2020-01-01T00:00:00Z')
    const env = t.env({ AGENTARIUM_DOGGYBAG_COLD_MIN_TOKENS: '0' })
    const p = runScript('doggybag.ts', ['prompt', 'claude-code'], { env,
      input: JSON.stringify({ session_id: 'sess', cwd, transcript_path: path, prompt: 'carry on' }) })
    assert.deepEqual([p.status, p.stderr], [0, ''])
    assert.ok(JSON.parse(p.stdout).systemMessage.includes('went cold'))
    for (const mode of ['start', 'end', 'prompt', 'write']) {
      const q = runScript('doggybag.ts', [mode], { env, input: 'not json' })
      assert.deepEqual([q.status, q.stderr], [0, ''], mode)
    }
  })
})

describe('statusline', () => {
  test('the most specific price wins', () => {
    const cfg = { prices: { opus: [9, 90], 'claude-opus-4-6': [6, 30] } }
    const r = statusline.ratesFor('claude-opus-4-6', cfg)
    assert.deepEqual([r.input, r.output], [6, 30])
    assert.ok(Math.abs(r.cache_read - 0.6) < 1e-9)
    assert.equal(statusline.ratesFor('claude-opus-4-7', cfg).input, 9)   // only the family override matches
    assert.deepEqual(statusline.priceFor('mystery', {}), statusline.DEFAULT_PRICE)
  })

  test('model ids without a display name read as Claude names', () => {
    assert.equal(statusline.prettyModelName('claude-opus-5-5'), 'Claude Opus 5.5')
    assert.equal(statusline.prettyModelName('claude-opus-5-5[1m]'), 'Claude Opus 5.5')
    assert.equal(statusline.prettyModelName('claude-opus-5'), 'Claude Opus 5')
    assert.equal(statusline.prettyModelName('claude-opus-4-1-20250805'), 'Claude Opus 4.1')
    assert.equal(statusline.prettyModelName('claude-3-5-haiku-20241022'), 'Claude 3.5 Haiku')
    assert.equal(statusline.prettyModelName('gpt-5'), 'gpt-5')
    const info = statusline.gather({ model: { id: 'claude-opus-5-5' }, context_window: { used_percentage: 40 } }, { ...statusline.DEFAULT_CFG }, {})
    assert.equal(info.model, 'Claude Opus 5.5')
    const named = statusline.gather({ model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' }, context_window: { used_percentage: 40 } }, { ...statusline.DEFAULT_CFG }, {})
    assert.equal(named.model, 'Opus 5.5')
  })

  test('gather accepts a string model', () => {
    const info = statusline.gather({ model: 'gpt-5', context_window: { used_percentage: 40 } }, { ...statusline.DEFAULT_CFG }, {})
    assert.deepEqual([info.model, info.pct], ['gpt-5', 40])
  })

  test('the live transcript survives the cache trim', (c) => {
    const t = useTemp(c)
    const state: Record<string, any> = { transcripts: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`/old/${i}.jsonl`, { offset: 1e9, seen: i }])) }
    const path = writeTranscript(t.home, 'live', [assistant('m1')])
    statusline.scanTranscript(path, state, { ...statusline.DEFAULT_CFG })
    assert.ok(path in state.transcripts)
    assert.equal(Object.keys(state.transcripts).length, 20)
  })

  test('streamed copies of one message count once', (c) => {
    const t = useTemp(c)
    const path = writeTranscript(t.home, 'stream', [assistant('m1', [], { output_tokens: 5 }), assistant('m1', [], { output_tokens: 50 }), assistant('m2', [], { output_tokens: 1 })])
    const st = statusline.scanTranscript(path, {}, { ...statusline.DEFAULT_CFG })!
    assert.deepEqual([st.msgs, st.tok.output], [2, 51])
  })

  test('a plain render', () => {
    const info = { model: 'Sonnet', total: 12_300, cost: 1.5, symbol: '£', estimated: true, pct: 50, ttl: 300, remaining: 90 }
    const line = statusline.render(info, new statusline.Style('dark', false, true), { ...statusline.DEFAULT_CFG })
    assert.equal(line, '* Sonnet | ######------ 50% ctx | 12.3K tok | ~£1.50 | [# ] 01:30 cache')
  })
})

describe('bundle: one file from a script and the modules it imports', () => {
  const files = (dir: string, all: Record<string, string>) => {
    for (const [name, text] of Object.entries(all)) {
      mkdirSync(join(dir, name, '..'), { recursive: true })
      writeFileSync(join(dir, name), text)
    }
  }

  test('inlines each local module once, in order, in a scope of its own, and the result runs anywhere', (c) => {
    const t = useTemp(c)
    const src = join(t.home, 'src')
    files(src, {
      'main.ts': [
        "#!/usr/bin/env node",
        "/** The entry. */",
        "import { basename } from 'node:path'",
        "import { twice, label as name, type Shape } from './lib/a.ts'",
        "import * as b from './lib/b.ts'",
        "import type { Never } from './lib/types.ts'",
        "const s: Shape = { n: twice(b.base) }",
        "console.log(name, s.n, b.dollars(), basename('/x/y.ts'))",
      ].join('\n') + '\n',
      'lib/a.ts': [
        "import { join } from 'node:path'",
        "import { base } from './b.ts'",
        "export type Shape = { n: number }",
        "const pad = 'a'                       // the same name as b's: each module has its own scope",
        "export function twice(x: number): number { return x * 2 + base - base }",
        "const label = join(pad, 'b')",
        "export { label }",
      ].join('\n') + '\n',
      'lib/b.ts': [
        "const pad = 'b'",
        "export const base = 21",
        "export const dollars = () => '$&' + `${pad}$1`",
      ].join('\n') + '\n',
      'lib/types.ts': "export default {}\n",            // type-only: never read for code, so its default export is no trouble
    })
    const out = bundle(join(src, 'main.ts'))
    assert.ok(out.startsWith('#!/usr/bin/env node\n// Built from'))
    assert.equal(out.match(/^const __\S+ = \(\(\) => \{$/gm)?.length, 2, 'a.ts and b.ts, b.ts once')
    assert.ok(out.indexOf('lib/b.ts') < out.indexOf('lib/a.ts'), 'a dependency comes first')
    assert.ok(!out.includes('lib/types.ts'))
    const away = join(t.home, 'elsewhere')
    mkdirSync(away)
    writeFileSync(join(away, 'built.mts'), out)
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(away, 'built.mts')], { encoding: 'utf8' })
    assert.equal(r.stderr, '')
    assert.equal(r.stdout, `${join('a', 'b')} 42 $&b$1 y.ts\n`)
    assert.equal(bundle(join(away, 'built.mts')), out, 'building a built file changes nothing')
  })

  test("refuses what it can't inline, naming the file and line", (c) => {
    const t = useTemp(c)
    for (const [body, why] of [['export default 1', /m\.ts:2: can't inline `export default`/],
      ["export { x } from './y.ts'", /can't inline `export \.\.\. from`/],
      ['export let n = 1', /m\.ts:2: can't inline `export let`/],
      ['export const { a } = { a: 1 }', /m\.ts:2: can't inline a destructured export/]] as [string, RegExp][]) {
      files(t.home, { 'e.ts': "import { n } from './m.ts'\nconsole.log(n)\n", 'm.ts': `// m\n${body}\n`, 'y.ts': 'export const x = 1\n' })
      assert.throws(() => bundle(join(t.home, 'e.ts')), why, body)
    }
  })

  test('the status line builds, and its build has the engine inside', () => {
    const out = bundle(join(SCRIPTS, 'statusline.ts'))
    for (const m of ['agentarium/engine/currency.ts', 'agentarium/engine/pricing.ts', 'agentarium/engine/allowance.ts', 'agentarium/profile.ts']) {
      assert.ok(out.includes(`// ---- ${m}\n`), m)
    }
    assert.ok(!out.includes('// ---- scripts/bundle.ts'), 'the bundler stays out of what it builds')
    assert.equal(statusline.built(), out)
  })
})

describe('status line install', () => {
  // --sync is the plugin's SessionStart hook: it offers, auto-installs and refreshes the CLI
  // status line.
  function setup(c: Parameters<typeof useTemp>[0]) {
    const t = useTemp(c)
    const h = t.home
    const env = t.env({ AGENTARIUM_HOME: join(h, '.agentarium'), CLAUDE_CONFIG_DIR: join(h, '.claude'), COPILOT_HOME: join(h, '.copilot') })
    const settings = join(h, '.claude', 'settings.json')
    const copy = join(h, '.agentarium', 'statusline.mts')
    const run = (args: string[], extra: Env = {}) => {
      const p = runScript('statusline.ts', args, { input: '{}', env: { ...env, ...extra } })
      assert.equal(p.status, 0, p.stderr)
      return p.stdout
    }
    const cmd = (path = settings) => JSON.parse(readFileSync(path, 'utf8')).statusLine.command as string
    return { t, h, env, settings, copy, run, cmd }
  }

  test('installs by default', (c) => {
    const { run, copy, cmd } = setup(c)
    assert.ok(JSON.parse(run(['--sync'])).systemMessage.includes('installed'))
    assert.ok(cmd().includes(copy))
  })

  test('the installed command really renders', (c) => {
    const { run, cmd } = setup(c)
    run(['--sync'])
    const p = spawnSync(cmd(), { shell: true, input: JSON.stringify({ model: { display_name: 'Opus' }, context_window: { used_percentage: 40 } }),
      encoding: 'utf8', cwd: '/' })
    assert.equal(p.status, 0, p.stderr)
    assert.ok(p.stdout.includes('Opus'))
    assert.equal(p.stderr, '')
  })

  test('ask offers once, then stays quiet', (c) => {
    const { run, settings } = setup(c)
    assert.ok(JSON.parse(run(['--sync'], { AGENTARIUM_STATUSLINE: 'ask' })).systemMessage.includes('/agentarium:statusline'))
    assert.equal(run(['--sync'], { AGENTARIUM_STATUSLINE: 'ask' }), '')
    assert.ok(!existsSync(settings))
  })

  test('--keep-existing skips another status line', (c) => {
    const { run, settings, copy, cmd } = setup(c)
    mkdirSync(join(settings, '..'), { recursive: true })
    writeFileSync(settings, JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }))
    assert.ok(run(['--install', 'claude', '--keep-existing']).includes('Skipped claude'))
    assert.equal(cmd(), 'mine')
    run(['--install', 'claude'])                                       // without the flag it replaces it
    assert.ok(cmd().includes(copy))
  })

  test('a settings file that is not JSON is left alone', (c) => {
    const { env, settings } = setup(c)
    mkdirSync(join(settings, '..'), { recursive: true })
    writeFileSync(settings, '{ nope')
    const p = runScript('statusline.ts', ['--install', 'claude'], { env })
    assert.equal(p.status, 1)
    assert.ok(p.stderr.includes('is not valid JSON'))
    assert.equal(readFileSync(settings, 'utf8'), '{ nope')
  })

  test('off never offers', (c) => {
    const { run } = setup(c)
    assert.equal(run(['--sync'], { AGENTARIUM_STATUSLINE: 'off' }), '')
  })

  test('auto installs and refreshes', (c) => {
    const { run, copy, cmd } = setup(c)
    assert.ok(run(['--sync'], { AGENTARIUM_STATUSLINE: 'auto' }).includes('installed'))
    assert.ok(cmd().includes(copy))
    writeFileSync(copy, '// stale\n')
    assert.equal(run(['--sync']), '')
    const installed = readFileSync(copy, 'utf8')
    assert.equal(installed, bundle(join(SCRIPTS, 'statusline.ts')), 'built from the source and the engine')
    assert.doesNotMatch(installed, /^import [^\n]*from '\.{1,2}\//m, 'nothing left to import from the plugin')
    const before = statSync(copy).mtimeMs
    assert.equal(run(['--sync']), '')
    assert.equal(statSync(copy).mtimeMs, before, 'an up-to-date copy is left as it is')
    assert.ok(existsSync(join(copy, '..', 'model-prices.json')))
    assert.ok(run(['--status']).includes('claude status line: installed'))
    assert.ok(run(['--status']).includes('claude band row (desktop app, VS Code): on'))
  })

  test('leaves another status line alone', (c) => {
    const { run, settings, cmd } = setup(c)
    mkdirSync(join(settings, '..'), { recursive: true })
    writeFileSync(settings, JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }))
    assert.equal(run(['--sync'], { AGENTARIUM_STATUSLINE: 'auto' }), '')
    assert.equal(cmd(), 'mine')
    assert.ok(run(['--status']).includes('another status line'))
  })

  test('the sync message names the band in the desktop app', (c) => {
    const { run } = setup(c)
    const msg = JSON.parse(run(['--sync'], { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' })).systemMessage
    assert.ok(msg.includes('status line installed'))
    assert.ok(msg.includes('in the band above the prompt box'))
    run(['--uninstall', 'claude'])
    assert.ok(JSON.parse(run(['--sync'])).systemMessage.includes('restart Claude Code'))
  })
})

describe('sommelier', () => {
  test('score tiers', () => {
    const tiers = ['create a hello world console app', 'add a /health endpoint to the flask api',
      'refactor the auth module across all services and migrate the database schema',
      'design the architecture for a distributed queue and compare the trade-offs'].map((p) => sommelier.score(p).tier)
    assert.deepEqual(tiers, ['SIMPLE', 'MEDIUM', 'COMPLEX', 'REASONING'])
  })

  test('the tier map from env', () => withEnv({ AGENTARIUM_ROUTER_TIERS: 'REASONING=fable' }, () => {
    const r = sommelier.score('design the architecture and compare the trade-offs', 0, sommelier.loadConfig())
    assert.equal(r.model, 'fable')
    assert.ok(sommelier.resolveModel('fable').startsWith('claude-fable'))
  }))

  test('tierOf', () => {
    assert.deepEqual(['claude-haiku-x', 'Sonnet', 'opus', 'claude-fable-5-2', 'gpt-5'].map(sommelier.tierOf), [1, 2, 3, 4, null])
  })

  const handle = (c: Parameters<typeof useTemp>[0], prompt: string, model = 'claude-opus-5-5', mode = 'route') => {
    const t = useTemp(c)
    return withEnv({ AGENTARIUM_SOMMELIER: mode, ANTHROPIC_BASE_URL: '', AGENTARIUM_DB: join(t.home, 'db.sqlite') },
      () => sommelier.handle({ session_id: 's', model, prompt }))
  }

  test('routes a simple prompt down', async (c) => {
    const out = (await handle(c, 'create a hello world console app'))!
    assert.ok(!('decision' in out))
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
    assert.ok(out.hookSpecificOutput.additionalContext.includes('model: "haiku"'))
    assert.ok(out.systemMessage.includes('down to Haiku'))
  })

  test('routes a hard prompt up', async (c) => {
    const out = (await handle(c, 'design the architecture for a distributed queue and compare trade-offs', 'claude-haiku-5-5'))!
    assert.ok(out.hookSpecificOutput.additionalContext.includes('model: "opus"'))
  })

  test('a forced model', async (c) => {
    const out = (await handle(c, 'sonnet: summarise the README'))!
    assert.ok(out.hookSpecificOutput.additionalContext.includes('model: "sonnet"'))
  })

  test('leaves follow-ups, the bypass and the same tier alone', async (c) => {
    assert.equal(await handle(c, 'yes, do it'), null)
    assert.equal(await handle(c, 'create a hello world console app', 'claude-haiku-5-5'), null)
    assert.equal(await handle(c, 'keep-model: create a hello world console app'), null)
    assert.equal(await handle(c, 'create a hello world console app', 'claude-opus-5-5', 'proxy'), null)
  })

  test('block mode still pauses', async (c) => {
    assert.equal((await handle(c, 'create a hello world console app', 'claude-opus-5-5', 'block'))!.decision, 'block')
  })

  // A budget running down: sommelier routes down harder and stops routing up, before budget's pause.
  const underBudget = (c: Parameters<typeof useTemp>[0], spentUsd: number, prompt: string, model = 'claude-opus-5-5',
    extra: Record<string, string> = {}) => {
    const t = useTemp(c)
    const dbPath = join(t.home, 'db.sqlite')
    const db = store.connect(dbPath)
    try {
      db.run("INSERT INTO sessions(session_id) VALUES('s')")
      store.setCost(db, 's', spentUsd, model)
    } finally {
      db.close()
    }
    return withEnv({ AGENTARIUM_SOMMELIER: 'route', ANTHROPIC_BASE_URL: '', AGENTARIUM_DB: dbPath, AGENTARIUM_CURRENCY: 'USD',
      AGENTARIUM_BUDGET_DAILY: '10', AGENTARIUM_BUDGET_SESSION: undefined, AGENTARIUM_BUDGET_MODE: undefined, ...extra },
    () => sommelier.handle({ session_id: 's', model, prompt }))
  }
  const routine = 'add a /health endpoint to the flask api'           // MEDIUM: Sonnet

  test('a budget under pressure squeezes the tiers down', async (c) => {
    assert.equal(sommelier.score(routine).tier, 'MEDIUM')
    assert.equal(sommelier.score(routine, 0, sommelier.squeezed(sommelier.loadConfig())).tier, 'SIMPLE')
    const calm = (await underBudget(c, 2, routine))!
    assert.ok(calm.hookSpecificOutput.additionalContext.includes('model: "sonnet"'))
    const pressed = (await underBudget(c, 8.5, routine))!                // 85% of the daily limit
    assert.ok(pressed.hookSpecificOutput.additionalContext.includes('model: "haiku"'))
    assert.ok(pressed.systemMessage.includes("today's budget 85% spent"))
  })

  test('a budget under pressure never routes up', async (c) => {
    const hard = 'design the architecture for a distributed queue and compare trade-offs'
    assert.ok((await underBudget(c, 2, hard, 'claude-haiku-5-5'))!.hookSpecificOutput.additionalContext.includes('model: "opus"'))
    assert.equal(await underBudget(c, 9, hard, 'claude-haiku-5-5'), null)
    assert.ok((await underBudget(c, 9, `opus: ${hard}`, 'claude-haiku-5-5'))!.hookSpecificOutput.additionalContext
      .includes('model: "opus"'))                                       // a forced model still wins
  })

  test('AGENTARIUM_SOMMELIER_BUDGET=off ignores the budget', async (c) => {
    const out = (await underBudget(c, 8.5, routine, 'claude-opus-5-5', { AGENTARIUM_SOMMELIER_BUDGET: 'off' }))!
    assert.ok(out.hookSpecificOutput.additionalContext.includes('model: "sonnet"'))
  })

  test('the hook command is quiet on bad input', (c) => {
    const t = useTemp(c)
    for (const input of ['', 'nope', '[1]', '{}']) {
      const p = runScript('sommelier.ts', [], { input, env: t.env() })
      assert.deepEqual([p.status, p.stdout, p.stderr], [0, '', ''])
    }
  })
})

describe('sommelier proxy', () => {
  // The proxy spends to the budget too: a squeezed score, and never up from the conversation's model.
  test('routes to the budget', async () => {
    let p: { kind: 'daily' | 'session', pct: number } | null = null
    const sids: string[] = []
    const router = new sommelier.Router(sommelier.loadConfig(), { pressure: (sid) => (sids.push(sid), p) })
    const body = (msgs: object[]) => ({ model: 'sommelier', system: 's', messages: msgs })
    const routine = { role: 'user', content: 'add a /health endpoint to the flask api' }
    assert.match(router.decide(body([routine]), 100, 0, 'abc')[0], /sonnet/)
    assert.deepEqual(sids, ['abc'])
    p = { kind: 'daily', pct: 85 }
    const fresh = new sommelier.Router(sommelier.loadConfig(), { pressure: () => p })
    const [m, why] = fresh.decide(body([routine]), 100, 0)
    assert.match(m, /haiku/)
    assert.ok(why.includes("today's budget 85% spent"), why)
    // after Haiku, a hard prompt stays on Haiku while the budget is tight; a forced model still wins
    const hard = [routine, { role: 'assistant', content: 'done' },
      { role: 'user', content: 'design the architecture for a distributed queue and compare trade-offs' }]
    const [m2, why2] = fresh.decide(body(hard), 100, 1000)
    assert.match(m2, /haiku/)
    assert.ok(why2.includes('not routing up on a tight budget'), why2)
    const forced = [...hard, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'opus: now do it properly' }]
    assert.match(fresh.decide(body(forced), 100, 2000)[0], /opus/)
    p = null
    assert.match(fresh.decide(body([...forced, { role: 'assistant', content: 'ok' }, hard[2]]), 100, 3000)[0], /opus/)
  })

  test('reads the session id from the header or the metadata', () => {
    assert.equal(sommelier.sessionId({ 'x-claude-code-session-id': 'abc-1' }, {}), 'abc-1')
    assert.equal(sommelier.sessionId({}, { metadata: { user_id: 'user_x_account_y_session_0f0e1d2c-aaaa' } }), '0f0e1d2c-aaaa')
    assert.equal(sommelier.sessionId({}, {}), null)
  })

  // The routing proxy against a fake upstream.
  test('routing', async (c) => {
    const t = useTemp(c)
    const seen: string[] = []
    const up = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (b) => chunks.push(b))
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        const b = JSON.parse(text)
        seen.push(b.model)
        if (b.model.startsWith('claude-haiku') && text.includes('FAIL')) {
          res.writeHead(529)
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        for (let i = 0; i < 3; i++) res.write(`data: ${i}\n\n`)
        res.end()
      })
    })
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r))
    c.after(() => up.close())
    await withEnv({ AGENTARIUM_DB: join(t.home, 'db.sqlite') }, async () => {
      const srv = await sommelier.serve(0, { upstream: `http://127.0.0.1:${(up.address() as AddressInfo).port}` })
      c.after(() => srv.close())
      const port = (srv.address() as AddressInfo).port
      const call = async (msgs: object[], model = 'sommelier') => (await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, system: 's', messages: msgs }),
      })).text()

      const first = { role: 'user', content: 'create a hello world console app' }
      assert.equal((await call([first])).split('data:').length - 1, 3)            // the stream passes through
      const loop = [first, { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }]
      await call(loop)
      const hard = [...loop, { role: 'assistant', content: 'done' },
        { role: 'user', content: 'design the architecture for a queue and compare trade-offs' }]
      await call(hard)
      await call([...hard, { role: 'assistant', content: 'x'.repeat(200000) }, { role: 'user', content: 'fix the typo' }])   // warm + big context: stays put
      await call([{ role: 'user', content: 'FAIL fix the typo' }])                // haiku fails -> fallback
      await call([first], 'claude-haiku-5-5')                                      // not ours: untouched
      assert.deepEqual(seen.map((m) => m.split('-')[1]), ['haiku', 'haiku', 'opus', 'opus', 'haiku', 'opus', 'haiku'])
      const health = await (await fetch(`http://127.0.0.1:${port}/sommelier/health`)).json() as any
      assert.equal(health.ok, true)
    })
  })
})

describe('the agentarium command', { skip: !POSIX && 'uses a shell-script stand-in for claude' }, () => {
  function setup(c: Parameters<typeof useTemp>[0]) {
    const t = useTemp(c)
    const h = t.home
    const fakebin = t.mkdir('fakebin')
    const log = join(h, 'claude.log')
    fakeClaude(fakebin, log, { latest: VERSION })
    const env: Env = t.env({ AGENTARIUM_HOME: join(h, '.agentarium'), CLAUDE_CONFIG_DIR: join(h, '.claude'),
      COPILOT_HOME: join(h, '.copilot'), SHELL: '/bin/bash', PATH: `${fakebin}:/usr/bin:/bin` })
    const settings = join(h, '.claude', 'settings.json')
    const cli = (...args: string[]) => {
      const p = runScript('cli.ts', args, { env, timeout: 60_000 })
      assert.equal(p.status, 0, p.stderr)
      return p.stdout
    }
    return { t, h, env, settings, log, cli }
  }

  test('setup installs the plugin, the status line and the launcher', (c) => {
    const { h, settings, log, cli } = setup(c)
    assert.ok(cli('setup').includes(`plugin ${VERSION} installed`))
    assert.ok(readFileSync(log, 'utf8').includes('plugin install agentarium@agentarium'))
    assert.ok(JSON.parse(readFileSync(settings, 'utf8')).statusLine.command.includes('statusline.mts'))
    const launcher = join(h, '.local', 'bin', 'agentarium')
    assert.ok(statSync(launcher).isFile())
    const rc = join(h, process.platform === 'darwin' ? '.bash_profile' : '.bashrc')   // what bash reads
    assert.ok(readFileSync(rc, 'utf8').includes('added by the agentarium installer'))
    assert.equal(readFileSync(join(h, '.agentarium', 'node'), 'utf8').trim(), process.execPath.replaceAll('\\', '/'))
    const p = spawnSync(launcher, ['help'], { encoding: 'utf8' })                      // the launcher runs the CLI
    assert.ok(p.stdout.includes('one command for setup'), p.stderr)
    cli('setup')                                                                       // idempotent: one PATH line only
    assert.equal(readFileSync(rc, 'utf8').split('agentarium installer').length - 1, 1)

    cli('uninstall')
    assert.ok(!('statusLine' in JSON.parse(readFileSync(settings, 'utf8'))))
    assert.ok(!existsSync(launcher))
    assert.ok(!readFileSync(rc, 'utf8').includes('agentarium'))
    assert.ok(readFileSync(log, 'utf8').includes('plugin uninstall agentarium@agentarium'))
  })

  test("setup keeps someone else's status line", (c) => {
    const { settings, cli } = setup(c)
    mkdirSync(join(settings, '..'), { recursive: true })
    writeFileSync(settings, JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }))
    assert.ok(cli('setup', '--no-plugin').includes('kept your existing status line'))
    assert.equal(JSON.parse(readFileSync(settings, 'utf8')).statusLine.command, 'mine')
    cli('uninstall')                                                                  // and uninstall leaves it alone too
    assert.equal(JSON.parse(readFileSync(settings, 'utf8')).statusLine.command, 'mine')
  })

  test('no assistant found still gives a command', (c) => {
    const { t, env, cli } = setup(c)
    env.PATH = join(t.home, 'empty')
    assert.ok(cli('setup').includes('Neither Claude Code'))
  })

  test('the dashboard runs in the background and stops', async (c) => {
    const { cli } = setup(c)
    const port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port
        s.close(() => resolve(p))
      })
    })
    const out = cli('dashboard', '--demo', '--no-open', '--port', String(port))
    try {
      assert.ok(out.includes('running on'))
      assert.ok(await dashboard.portBusy(port))
    } finally {
      assert.ok(cli('dashboard', '--stop').includes('Stopped'))
    }
  })
})

describe('the agentarium command: version and names', () => {
  const cli = (env: Env, ...args: string[]) => runScript('cli.ts', args, { env, timeout: 60_000 })

  test('--version is the version in the manifests', (c) => {
    const t = useTemp(c)
    const version = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8')).version
    for (const flag of ['--version', '-v', 'version']) assert.equal(cli(t.env(), flag).stdout.trim(), `agentarium ${version}`)
    assert.ok(cli(t.env()).stdout.includes(`version      ${version}`))         // the overview says it too
  })

  test('a hyphenated helper answers to one word; a descriptive name does not', (c) => {
    const t = useTemp(c)
    for (const name of ['bang-for-buck', 'bangforbuck', 'all-you-can-eat', 'allyoucaneat', 'value-meter']) {
      const p = cli(t.env(), name, '--json')
      assert.equal(p.status, 0, `${name}: ${p.stderr}`)
    }
    const p = cli(t.env(), 'valuemeter')
    assert.equal(p.status, 2)
    assert.ok(p.stdout.includes('Unknown command: valuemeter'))
  })
})

describe('installer scripts', () => {
  test('install.sh is valid and runs cli setup', () => {
    const text = readFileSync(join(ROOT, 'install.sh'), 'utf8')
    assert.ok(text.includes('scripts/cli.ts" setup'))
    assert.ok(text.trimEnd().endsWith('main "$@"'))                     // nothing runs until fully downloaded
    if (POSIX) {
      const r = spawnSync('sh', ['-n', join(ROOT, 'install.sh')], { encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
    }
  })

  test('install.ps1 runs cli setup', () => {
    assert.ok(readFileSync(join(ROOT, 'install.ps1'), 'utf8').includes("scripts\\cli.ts') setup"))
  })

  test('both pin the same Node.js release', () => {
    const v = (f: string) => /v24\.\d+\.\d+/.exec(readFileSync(join(ROOT, f), 'utf8'))?.[0]
    assert.ok(v('install.sh'))
    assert.equal(v('install.sh'), v('install.ps1'))
  })
})

describe('run.sh', { skip: !POSIX && 'needs a POSIX sh; Windows CI runs it through Git Bash' }, () => {
  // scripts/run.sh: how every hook and skill finds Node.js, on any OS.
  function setup(c: Parameters<typeof useTemp>[0]) {
    const t = useTemp(c)
    const bin = t.mkdir('bin')
    const nodebin = t.mkdir('nodebin')                                  // Node.js lives here, on PATH or not
    const cache = join(t.home, '.agentarium', 'node')
    const probe = join(SCRIPTS, `_run_probe_${process.pid}.ts`)
    writeFileSync(probe, "import { readFileSync } from 'node:fs'\nconsole.log(readFileSync(0, 'utf8').toUpperCase(), JSON.stringify(process.argv.slice(2)))\nprocess.exitCode = 3\n")
    c.after(() => unlinkSync(probe))
    for (const tool of ['dirname', 'head', 'tr', 'mkdir']) {             // what run.sh itself needs
      const which = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim()
      symlinkSync(which, join(bin, tool))
    }
    const link = (name: string) => symlinkSync(process.execPath, join(nodebin, name))
    const runSh = (onPath = true) => spawnSync('/bin/sh', [join(SCRIPTS, 'run.sh'), probe.split(sep).at(-1)!, 'a', 'b c'], {
      input: 'hi', encoding: 'utf8', timeout: 30_000, env: t.env({ PATH: onPath ? `${bin}:${nodebin}` : bin }) as NodeJS.ProcessEnv })
    return { t, bin, nodebin, cache, link, runSh }
  }

  test('passes stdin, args and the exit code through, and caches the Node.js it found', (c) => {
    const { cache, link, runSh } = setup(c)
    link('node')
    const r = runSh()
    assert.equal(r.status, 3, r.stderr + r.stdout)
    assert.ok(r.stdout.includes('HI ["a","b c"]'))
    assert.equal(r.stderr, '')
    assert.equal(realpathSync(readFileSync(cache, 'utf8').trim()), realpathSync(process.execPath))
    assert.equal(runSh(false).status, 3)                                // only the cache can work
  })

  test('a stale cache falls back, and a missing Node.js never blocks', (c) => {
    const { cache, link, runSh } = setup(c)
    mkdirSync(join(cache, '..'), { recursive: true })
    writeFileSync(cache, '/nowhere/node.exe\n')
    const r = runSh()
    assert.equal(r.status, 0)                                           // no Node.js at all: warn, don't block
    assert.ok(r.stderr.includes('Node.js 22.18+ not found'))
    link('node')
    assert.equal(runSh().status, 3)
  })

  test('an old Node.js is not used', (c) => {
    const { nodebin, runSh } = setup(c)
    writeFileSync(join(nodebin, 'node'), '#!/bin/sh\nexit 1\n')          // fails the version probe, like Node 20 would
    chmodSync(join(nodebin, 'node'), 0o755)
    const r = runSh()
    assert.equal(r.status, 0)
    assert.ok(r.stderr.includes('Node.js 22.18+ not found'))
  })
})

describe('launcher wiring', () => {
  test('every hook and skill goes through the launcher', () => {
    const cc = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8'))
    const cp = JSON.parse(readFileSync(join(ROOT, 'copilot-hooks.json'), 'utf8'))
    const cmds: string[] = Object.values(cc.hooks).flatMap((arms: any) => arms.flatMap((g: any) => g.hooks.map((h: any) => h.command)))
    cmds.push(...Object.values(cp.hooks).flatMap((arms: any) => arms.map((h: any) => h.bash)))
    for (const cmd of cmds) {
      assert.match(cmd, /^sh \S*run\.sh"? \w+\.ts/, cmd)
      assert.ok(statSync(join(SCRIPTS, cmd.split('run.sh')[1].replaceAll('"', '').trim().split(/\s+/)[0])).isFile(), cmd)
    }
    for (const h of Object.values(cp.hooks).flat() as any[]) {
      assert.ok(h.powershell.includes('.agentarium/node'))
      assert.ok(/scripts\\launch\.mjs \w+\.ts/.test(h.powershell), h.powershell)     // PowerShell starts the launcher too
    }
    for (const skill of readdirSync(join(ROOT, 'skills'))) {
      const text = readFileSync(join(ROOT, 'skills', skill, 'SKILL.md'), 'utf8')
      assert.ok(!text.includes('node "${CLAUDE_PLUGIN_ROOT}'), skill)
      assert.ok(!/\.py\b/.test(text), skill)
    }
    assert.ok(readFileSync(join(ROOT, 'hooks', 'band.tsx'), 'utf8').includes("'statusline.ts', '--json'"))
  })
})
