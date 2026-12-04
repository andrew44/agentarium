/** The hook and mod runtime (agentarium/core): translation, decisions, the dispatcher, mods, settings. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'

import { runScript, useTemp, withEnv } from './helpers.ts'
import {
  checkSettings, defineMod, dispatch, hookInput, HOOK_EVENTS, hookTimeout, mergeOutputs, ordered, render, settingProblem, settingValue,
  stepLimit, STEP_LIMITS, stepsFor, validate, within, type Decision, type HookHandler, type ModDefinition, type ModModule,
} from '../agentarium/core/index.ts'
import { getAdapter } from '../agentarium/platform/registry.ts'
import { logErr } from '../agentarium/util.ts'
import { declaredSettings, MODS } from '../scripts/mods.ts'

let n = 0
/** A mod with in-memory handlers and a unique id (modules are cached per process by id). */
function mod(hooks: Record<string, HookHandler>, spec: Partial<ModDefinition> & Pick<ModDefinition, 'hooks'>, extra: Partial<ModModule> = {}): ModDefinition {
  return defineMod({ id: `t${++n}`, summary: 'a test mod', load: async () => ({ hooks, ...extra }), ...spec })
}

const claudeTool = (tool: string, input: object = {}) => JSON.stringify({ session_id: 's1', cwd: '/w', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input })

describe('hookInput: every platform translated into one shape', () => {
  test('the same Bash call, as Claude Code, Copilot CLI and VS Code send it', () => {
    const cc = hookInput(getAdapter('claude-code'), { session_id: 'a', cwd: '/w', tool_name: 'Bash', tool_input: { command: 'npm test' } }, 'tool_call')
    const cp = hookInput(getAdapter('copilot'), { sessionId: 'a', cwd: '/w', toolName: 'bash', toolArgs: JSON.stringify({ command: 'npm test' }) }, 'tool_call')
    const vs = hookInput(getAdapter('vscode'), { sessionId: 'a', cwd: '/w', tool_name: 'run_in_terminal', tool_input: { command: 'npm test' } }, 'tool_call')
    for (const i of [cc, cp, vs]) {
      assert.deepEqual([i.sessionId, i.cwd, i.tool?.kind, i.tool?.command, i.toolInput.command], ['a', '/w', 'shell', 'npm test', 'npm test'])
    }
    assert.deepEqual([cc.platform, cp.platform, vs.platform], ['claude-code', 'copilot', 'vscode'])
    assert.ok(Object.isFrozen(cc))
  })

  test('a prompt and a transcript; nothing invented for the fields an event lacks', () => {
    const p = hookInput(getAdapter('claude-code'), { session_id: 'a', prompt: 'fix it', transcript_path: '/t.jsonl' }, 'prompt')
    assert.deepEqual([p.prompt, p.transcript, p.tool, p.toolName], ['fix it', '/t.jsonl', null, ''])
    const empty = hookInput(getAdapter('copilot'), {}, 'session_end')
    assert.match(empty.sessionId, /^anon-/)
    assert.deepEqual([empty.cwd, empty.prompt, empty.transcript], [null, '', null])
  })

  test("each adapter names its own events, and doesn't pretend to have the others", () => {
    const cc = getAdapter('claude-code')
    const cp = getAdapter('copilot')
    const vs = getAdapter('vscode')
    assert.equal(cc.hookEvent({ hook_event_name: 'PreToolUse' }), 'tool_call')
    assert.equal(cp.hookEvent({ hookEventName: 'userPromptSubmitted' }), 'prompt')
    assert.equal(cp.hookEvent({ hookEventName: 'USERPROMPTSUBMITTED' }), 'prompt')
    assert.equal(vs.hookEvent({ hookEventName: 'Stop' }), 'turn_end')
    assert.equal(cc.hookEvent({ hook_event_name: 'NoSuchEvent' }), null)
    assert.deepEqual(HOOK_EVENTS.filter((e) => cc.hasEvent(e)), [...HOOK_EVENTS])
    assert.deepEqual(HOOK_EVENTS.filter((e) => !cp.hasEvent(e)), ['subagent_end', 'compact', 'notification', 'turn_end'])
    assert.deepEqual(HOOK_EVENTS.filter((e) => !vs.hasEvent(e)), ['notification', 'session_end'])
    assert.ok(getAdapter('some-new-assistant').hasEvent('prompt'), 'an unknown platform is taken at its word')
  })
})

describe('render: many decisions, one output the platform understands', () => {
  const input = (source: string, event: 'tool_call' | 'prompt' | 'tool_result', payload: object = {}) => hookInput(getAdapter(source), payload, event)
  const warn = (message: string): Decision => ({ action: 'warn', message })

  test('a deny beats an ask; the notices ride along; equal denies are joined', () => {
    const out = render(getAdapter('claude-code'), input('claude-code', 'tool_call'), [
      { action: 'ask', message: 'confirm?' }, warn('loop'), { action: 'deny', message: 'flood' }, { action: 'deny', message: 'cap' }, warn('loop'),
    ])
    assert.deepEqual(out, { systemMessage: 'loop',
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'flood\n\ncap' } })
  })

  test('an interrupt beats a deny', () => {
    const out = render(getAdapter('claude-code'), input('claude-code', 'tool_call'), [{ action: 'deny', message: 'x' }, { action: 'interrupt', message: 'stop' }])
    assert.deepEqual([out?.continue, out?.stopReason], [false, 'stop'])
  })

  test('on a prompt the first pause decides alone', () => {
    const out = render(getAdapter('claude-code'), input('claude-code', 'prompt'), [warn('quote'), { action: 'block', message: 'over budget' },
      { action: 'context', message: 'note' }])
    assert.deepEqual(out, { decision: 'block', reason: 'over budget' })
    const nat = render(getAdapter('claude-code'), input('claude-code', 'prompt'), [{ action: 'native', output: { decision: 'block', reason: 'cold' } }, warn('x')])
    assert.deepEqual(nat, { decision: 'block', reason: 'cold' })
  })

  test('notes for the model go where the event takes them', () => {
    const out = render(getAdapter('claude-code'), input('claude-code', 'prompt'), [{ action: 'context', message: 'a' }, warn('w'), { action: 'context', message: 'b' }])
    assert.deepEqual(out, { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'a\n\nb' }, systemMessage: 'w' })
    const tool = render(getAdapter('claude-code'), input('claude-code', 'tool_call'), [{ action: 'context', message: 'n' }])
    assert.equal(tool?.hookSpecificOutput.hookEventName, 'PreToolUse')
  })

  test("a platform that can't express a decision gets the nearest it can, never a stricter one", () => {
    const cp = getAdapter('copilot')
    assert.deepEqual(render(cp, input('copilot', 'tool_call'), [{ action: 'ask', message: 'scope?' }]),
      { permissionDecision: 'deny', permissionDecisionReason: 'scope? Ask the user to confirm before doing this; if they agree, try again.' })
    assert.equal(render(cp, input('copilot', 'prompt'), [warn('ignored by Copilot')]), null)          // Copilot shows no notice
    assert.equal(render(getAdapter('vscode'), input('vscode', 'tool_result'), [{ action: 'replace', output: { stdout: 'x', stderr: '' } }]), null)
  })

  test('replace: only the first rewrite of a result counts', () => {
    const payload = { tool_name: 'Bash', tool_response: { stdout: 'long', stderr: '', interrupted: false } }
    const out = render(getAdapter('claude-code'), input('claude-code', 'tool_result', payload), [
      { action: 'replace', output: { stdout: 'short', stderr: '' } }, { action: 'replace', output: { stdout: 'other', stderr: '' } }])
    assert.deepEqual(out?.hookSpecificOutput.updatedToolOutput, { stdout: 'short', stderr: '', interrupted: false })
  })

  test('mergeOutputs keeps first values and joins messages', () => {
    assert.deepEqual(mergeOutputs([{ systemMessage: 'a', x: 1 }, null, { systemMessage: ' ', x: 2 }, { systemMessage: 'b' }]), { systemMessage: 'a\nb', x: 1 })
    assert.equal(mergeOutputs([{ hookSpecificOutput: { hookEventName: 'X' } }]), null)
  })
})

describe('dispatch: one process runs every mod on an event', () => {
  test('in order; a mod that throws is logged and the rest still run', async (c) => {
    const t = useTemp(c)
    const seen: string[] = []
    const a = mod({ guard: () => { seen.push('a'); throw new Error('boom') } }, { hooks: [{ event: 'tool_call', run: 'guard', platforms: ['claude-code'], order: 20 }] })
    const b = mod({ guard: () => { seen.push('b'); return { action: 'deny', message: 'no' } } }, { hooks: [{ event: 'tool_call', run: 'guard', platforms: ['claude-code'], order: 10 }] })
    const d = await withEnv({ AGENTARIUM_DB: t.db }, () => dispatch('tool_call', 'claude-code', claudeTool('Bash'), [a, b], { record: false }))
    assert.deepEqual(seen, ['b', 'a'])
    assert.equal(d.output?.hookSpecificOutput.permissionDecision, 'deny')
    assert.equal(d.results.find((r) => r.mod === a.id)?.error, 'boom')
    assert.match(readFileSync(t.db + '.err', 'utf8'), /tool_call guard\n.*boom/)
  })

  test('the error log keeps its newer half once it is full, so a fault on every hook run never fills the disk', (c) => {
    const t = useTemp(c)
    writeFileSync(t.db + '.err', Array.from({ length: 300 }, (_, i) => `old line ${i}\n`).join(''))
    logErr(t.db, 'the newest error', 2000)
    const log = readFileSync(t.db + '.err', 'utf8')
    assert.ok(log.length <= 1100, `${log.length} characters`)
    assert.match(log, /^old line \d+\n/, 'it starts on a whole line')
    assert.match(log, /old line 299\n\S+ the newest error\n$/)
  })

  test('a prompt stops at the first pause; nothing after it runs', async () => {
    const ran: string[] = []
    const mk = (name: string, out: Decision | null, order: number) =>
      mod({ prompt: () => { ran.push(name); return out } }, { hooks: [{ event: 'prompt', run: 'prompt', platforms: 'all', order }] })
    const mods = [mk('till', null, 1), mk('budget', { action: 'block', message: 'over' }, 2), mk('quote', { action: 'warn', message: 'q' }, 3)]
    const d = await dispatch('prompt', 'claude-code', JSON.stringify({ session_id: 's', prompt: 'hi' }), mods, { record: false })
    assert.deepEqual(ran, ['till', 'budget'])
    assert.deepEqual([d.output, d.decidedBy], [{ decision: 'block', reason: 'over' }, mods[1].id])
  })

  test('filters: platform, tool kind, tool name, a missing capability, a switched-off mod', async () => {
    const calls: string[] = []
    const h = (name: string): HookHandler => () => { calls.push(name) }
    const sw = { env: 'AGENTARIUM_X', about: '', default: 'on', values: ['on', 'off'] }
    const mods = [
      mod({ g: h('copilot-only') }, { hooks: [{ event: 'tool_call', run: 'g', platforms: ['copilot'], order: 1 }] }),
      mod({ g: h('edits') }, { hooks: [{ event: 'tool_call', run: 'g', platforms: ['claude-code'], kinds: ['code_edit'], order: 2 }] }),
      mod({ g: h('agents') }, { hooks: [{ event: 'tool_call', run: 'g', platforms: ['claude-code'], match: 'Agent|Task', order: 3 }] }),
      mod({ g: h('needs-models') }, { hooks: [{ event: 'tool_call', run: 'g', platforms: ['claude-code'], requires: ['available_models'], order: 4 }] }),
      mod({ g: h('off') }, { settings: [sw], switch: 'AGENTARIUM_X', hooks: [{ event: 'tool_call', run: 'g', platforms: ['claude-code'], order: 5 }] }),
      mod({ g: h('shell') }, { hooks: [{ event: 'tool_call', run: 'g', platforms: ['claude-code'], kinds: ['shell'], order: 6 }] }),
    ]
    const d = await withEnv({ AGENTARIUM_X: 'off' }, () => dispatch('tool_call', 'claude-code', claudeTool('Bash', { command: 'ls' }), mods, { record: false }))
    assert.deepEqual(calls, ['shell'])
    assert.deepEqual(d.skipped.map((s) => s.why), ['not a code_edit call', "Bash doesn't match Agent|Task",
      "claude-code can't: needs available_models", 'switched off (AGENTARIUM_X=off)'])
  })

  test('init once, cleanup always, even after a throw', async () => {
    const life: string[] = []
    const m = mod({ a: () => { life.push('a') }, b: () => { life.push('b'); throw new Error('x') } },
      { hooks: [{ event: 'turn_end', run: 'a', platforms: ['claude-code'], order: 1 }, { event: 'turn_end', run: 'b', platforms: ['claude-code'], order: 2 }] },
      { init: () => { life.push('init') }, cleanup: () => { life.push('cleanup') } })
    await dispatch('turn_end', 'claude-code', '{}', [m], { record: false })
    assert.deepEqual(life, ['init', 'a', 'b', 'cleanup'])
  })

  test('ctx.use reaches only a declared dependency; ctx.setting only a declared setting', async () => {
    const dep = mod({}, { hooks: [] }, { api: { twice: (x: number) => x * 2 } })
    const got: unknown[] = []
    const user = mod({ go: async (_i, ctx) => { got.push((await ctx.use<{ twice: (x: number) => number }>(dep.id)).twice(21)) } },
      { dependsOn: [dep.id], hooks: [{ event: 'session_end', run: 'go', platforms: ['claude-code'], order: 1 }] })
    const rogue = mod({ go: async (_i, ctx) => { got.push(await ctx.use(dep.id)) } }, { hooks: [{ event: 'session_end', run: 'go', platforms: ['claude-code'], order: 2 }] })
    const reader = mod({ go: (_i, ctx) => { got.push(ctx.setting('AGENTARIUM_Y')) } },
      { settings: [{ env: 'AGENTARIUM_Y', about: '', default: 'warn', values: ['warn', 'block'] }], hooks: [{ event: 'session_end', run: 'go', platforms: ['claude-code'], order: 3 }] })
    const d = await withEnv({ AGENTARIUM_Y: 'blok' }, () => dispatch('session_end', 'claude-code', '{}', [dep, user, rogue, reader], { record: false }))
    assert.deepEqual(got, [42, 'warn'])                                  // the typo falls back to the default
    assert.match(d.results.find((r) => r.mod === rogue.id)!.error!, /without listing it in dependsOn/)
  })

  test('bad input never throws and never says anything', async () => {
    const m = mod({ g: (i) => (i.tool?.kind === 'shell' ? { action: 'deny', message: 'x' } : null) }, { hooks: [{ event: 'tool_call', run: 'g', platforms: 'all', order: 1 }] })
    for (const raw of ['', 'not json', '[1,2]', '{}', '{"tool_name": 5}']) {
      for (const src of ['claude-code', 'copilot', 'vscode', 'unknown']) {
        const d = await dispatch('tool_call', src, raw, [m], { record: false })
        assert.equal(d.output, null, `${src} ${raw}`)
      }
    }
  })

  test('step times are recorded per event, and read back by latency', async (c) => {
    const t = useTemp(c)
    const m = mod({ g: () => null }, { hooks: [{ event: 'tool_call', run: 'g', platforms: ['claude-code'], order: 1 }] })
    await withEnv({ AGENTARIUM_DB: t.db }, () => dispatch('tool_call', 'claude-code', claudeTool('Read'), [m]))
    assert.deepEqual(t.rows('SELECT DISTINCT event, source FROM controller_events'), [{ event: 'tool_call', source: 'claude-code' }])
    const { latency } = await import('../scripts/controller.ts')
    assert.deepEqual(latency(t.db).map((r) => [r.event, r.step]), [['tool_call', m.id], ['tool_call', 'total']])
  })
})

describe('time limits: one slow step never costs the others their answer', () => {
  const wait = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(resolve, ms, value))
  const guard = (fn: HookHandler, order: number, limitMs?: number) =>
    mod({ g: fn }, { hooks: [{ event: 'tool_call', run: 'g', platforms: ['claude-code'], order, ...(limitMs ? { limitMs } : {}) }] })

  test('a step still waiting at its limit is left behind and its decisions dropped; the next one still answers', async (c) => {
    const t = useTemp(c)
    const slow = guard(() => wait(300, { action: 'deny', message: 'too late' }), 1, 40)
    const quick = guard(() => ({ action: 'deny', message: 'in time' }), 2)
    const t0 = performance.now()
    const d = await withEnv({ AGENTARIUM_DB: t.db }, () => dispatch('tool_call', 'claude-code', claudeTool('Bash'), [slow, quick], { record: false }))
    assert.ok(performance.now() - t0 < 250, 'it did not wait for the slow step')
    assert.equal(d.output?.hookSpecificOutput.permissionDecision, 'deny')
    assert.equal(d.output?.hookSpecificOutput.permissionDecisionReason, 'in time')
    const r = d.results.find((x) => x.mod === slow.id)!
    assert.deepEqual([r.timedOut, r.decisions, r.error, d.abandoned], [true, [], 'timed out after 40 ms', 1])
    assert.match(readFileSync(t.db + '.err', 'utf8'), /still running after 40 ms, left behind/)
  })

  test('a step that never waits finishes and keeps its decisions; it is logged as over its limit', async (c) => {
    const t = useTemp(c)
    const busy = guard(() => {
      const until = performance.now() + 30
      while (performance.now() < until) { /* a synchronous step can't be interrupted */ }
      return { action: 'deny', message: 'slow but sure' }
    }, 1, 5)
    const d = await withEnv({ AGENTARIUM_DB: t.db }, () => dispatch('tool_call', 'claude-code', claudeTool('Bash'), [busy], { record: false }))
    assert.equal(d.output?.hookSpecificOutput.permissionDecisionReason, 'slow but sure')
    assert.deepEqual([d.results[0].timedOut, d.abandoned], [false, 0])
    assert.match(readFileSync(t.db + '.err', 'utf8'), /took \d+ ms, over its 5 ms limit/)
  })

  test('past the run deadline the steps not yet started are skipped, and a step never waits beyond it', async (c) => {
    const t = useTemp(c)
    const ran: string[] = []
    const first = guard(async () => { ran.push('first'); return wait(200, null) }, 1)
    const second = guard(() => { ran.push('second'); return { action: 'deny', message: 'x' } }, 2)
    const d = await withEnv({ AGENTARIUM_DB: t.db }, () =>
      dispatch('tool_call', 'claude-code', claudeTool('Bash'), [first, second], { record: false, deadlineMs: 40 }))
    assert.deepEqual(ran, ['first'])
    assert.equal(d.results[0].timedOut, true, "the step's 3-second limit is cut to the deadline")
    assert.deepEqual(d.skipped.map((s) => [s.mod, s.why]), [[second.id, 'past the run deadline']])
    assert.match(readFileSync(t.db + '.err', 'utf8'), new RegExp(`${second.id} g didn't run`))
  })

  test('AGENTARIUM_CONTROLLER_STEP_MS sets every limit; 0 waits for every step', async () => {
    const late = guard(() => wait(60, { action: 'deny', message: 'waited' }), 1, 10_000)
    const run = () => dispatch('tool_call', 'claude-code', claudeTool('Bash'), [late], { record: false })
    assert.equal((await withEnv({ AGENTARIUM_CONTROLLER_STEP_MS: '15' }, run)).results[0].timedOut, true)
    assert.equal((await withEnv({ AGENTARIUM_CONTROLLER_STEP_MS: '0' }, run)).output?.hookSpecificOutput.permissionDecisionReason, 'waited')
  })

  test("a step's limit: the setting, else its own, else the event's; the hook timeout from the catalogue", () => {
    const sub = { event: 'turn_end', run: 'x', platforms: ['claude-code'], order: 1 } as const
    assert.equal(stepLimit('turn_end', sub, {}), STEP_LIMITS.turn_end)
    assert.equal(stepLimit('turn_end', { ...sub, limitMs: 900 }, {}), 900)
    assert.equal(stepLimit('turn_end', { ...sub, limitMs: 900 }, { AGENTARIUM_CONTROLLER_STEP_MS: '250' }), 250)
    assert.equal(stepLimit('turn_end', sub, { AGENTARIUM_CONTROLLER_STEP_MS: '0' }), Infinity)
    assert.equal(stepLimit('turn_end', sub, { AGENTARIUM_CONTROLLER_STEP_MS: 'soon' }), STEP_LIMITS.turn_end, 'a typo falls back')
    assert.ok(STEP_LIMITS.turn_end >= 15_000 + 1000, "turn end has room for till's label call (AGENTARIUM_LLM_TIMEOUT is at most 15 s)")
    assert.equal(hookTimeout('tool_call', [sub]), 15)
    assert.equal(hookTimeout('tool_call', [{ ...sub, timeout: 40 }]), 40)
    assert.equal(hookTimeout('turn_end', [{ ...sub, process: '--message' }]), 10, 'a process of its own keeps its own timeout')
    for (const e of HOOK_EVENTS) assert.ok(STEP_LIMITS[e] < hookTimeout(e, []) * 1000 - 2000, `${e}: a step's limit leaves the others time`)
    assert.match(validate([defineMod({ id: 'q', summary: 's', load: async () => ({}), hooks: [{ ...sub, limitMs: 0 }] })])[0], /limitMs must be more than 0/)
  })

  test('within: the value when it comes first, the timeout otherwise, and no limit for Infinity', async () => {
    assert.equal(await within(wait(5, 'v'), 200), 'v')
    assert.equal(typeof await within(wait(200, 'v'), 5), 'symbol')
    assert.equal(await within(wait(5, 'v'), Infinity), 'v')
  })

  test('a timed-out step is recorded, and doctor names it', async (c) => {
    const t = useTemp(c)
    const slow = guard(() => wait(200, null), 1, 10)
    await withEnv({ AGENTARIUM_DB: t.db }, () => dispatch('tool_call', 'claude-code', claudeTool('Read'), [slow]))
    assert.deepEqual(t.rows('SELECT step, timed_out FROM controller_events ORDER BY id'), [{ step: slow.id, timed_out: 1 }, { step: 'total', timed_out: 0 }])
    const { latency, latencyLines } = await import('../scripts/controller.ts')
    const rows = latency(t.db)
    assert.equal(rows.find((r) => r.step === slow.id)?.timedOut, 1)
    assert.match(latencyLines(rows).join('\n'), new RegExp(`${slow.id} .*! timed out 1 of 1`))
  })

  test('with a step left behind, the controller exits once its output is written', () => {
    const code = `import { write } from './agentarium/core/dispatch.ts'
setTimeout(() => {}, 20000)
await write({ ok: true }, true)`
    const t0 = Date.now()
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code],
      { cwd: join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 15_000 })
    assert.deepEqual([r.status, r.stdout], [0, '{"ok":true}\n'])
    assert.ok(Date.now() - t0 < 10_000, 'it did not wait for the pending timer')
  })
})

describe('mods: definitions, validation, order', () => {
  const base = { summary: 's', load: async () => ({}) }
  test('defineMod fills the defaults and finds the switch', () => {
    const m = defineMod({ id: 'demo', ...base, settings: [{ env: 'AGENTARIUM_DEMO', about: '', default: 'on', values: ['on', 'off'] }] })
    assert.deepEqual([m.name, m.switch, m.dependsOn, m.hooks], ['demo', 'AGENTARIUM_DEMO', [], []])
    assert.equal(defineMod({ id: 'quiet', ...base }).switch, null)
    assert.ok(Object.isFrozen(m))
  })

  test('validate names duplicates, unknown and circular dependencies, and a switch without off', () => {
    assert.deepEqual(validate([defineMod({ id: 'a', ...base, dependsOn: ['b'] }), defineMod({ id: 'b', ...base, dependsOn: ['a'] })]),
      ['circular dependency: a -> b -> a'])
    const p = validate([
      defineMod({ id: 'a', ...base }), defineMod({ id: 'a', ...base }),
      defineMod({ id: 'c', ...base, dependsOn: ['nope'] }), defineMod({ id: 'Bad-Id', ...base }),
      defineMod({ id: 'd', ...base, switch: 'AGENTARIUM_D', settings: [{ env: 'AGENTARIUM_D', about: '', default: 'on', values: ['on'] }] }),
    ])
    for (const want of [/a: declared 2 times/, /c: depends on nope/, /Bad-Id: an id is one lower-case word/, /AGENTARIUM_D has no off/]) {
      assert.ok(p.some((x) => want.test(x)), `${want}: ${p.join(' | ')}`)
    }
  })

  test('ordered puts each dependency first', () => {
    const mods = [defineMod({ id: 'x', ...base, dependsOn: ['z'] }), defineMod({ id: 'y', ...base }), defineMod({ id: 'z', ...base })]
    assert.deepEqual(ordered(mods).map((m) => m.id), ['z', 'x', 'y'])
    assert.throws(() => ordered([defineMod({ id: 'p', ...base, dependsOn: ['p'] })]), /circular/)
  })

  test('the real catalogue is valid, and every handler it names exists', async () => {
    assert.deepEqual(validate(MODS), [])
    for (const m of MODS) {
      const module = await m.load()
      for (const h of m.hooks) if (!h.process) assert.equal(typeof module.hooks?.[h.run], 'function', `${m.id} ${h.run}`)
    }
  })

  test("each platform's steps follow the catalogue, in order", () => {
    const names = (src: string, event: Parameters<typeof stepsFor>[1]) => stepsFor(MODS, event, getAdapter(src)).steps.map((s) => s.mod.id)
    assert.deepEqual(names('claude-code', 'prompt'), ['till', 'budget', 'holdup', 'sommelier', 'haggle', 'ballast', 'doggybag', 'blinkers', 'parrot'])
    assert.deepEqual(names('claude-code', 'tool_call'), ['diet', 'groundhog', 'haggle', 'blinkers', 'cachebuster', 'toomanycooks'])
    assert.deepEqual(names('copilot', 'tool_result'), ['till', 'diet', 'colander'])
    assert.deepEqual(names('vscode', 'tool_result'), ['till'])
    assert.deepEqual(names('copilot', 'turn_end'), [], 'Copilot CLI has no turn end')
  })
})

describe('settings: declared and checked', () => {
  const spec = { env: 'AGENTARIUM_DIET', about: '', default: 'block', values: ['block', 'warn', 'off'] }
  test('a valid value is used, an invalid one falls back to the default', () => {
    assert.equal(settingValue(spec, { AGENTARIUM_DIET: ' WARN ' }), 'warn')
    assert.equal(settingValue(spec, { AGENTARIUM_DIET: 'blok' }), 'block')
    assert.equal(settingProblem({ env: 'X', about: '', default: '5', number: { min: 1 } }, '0'), 'below 1')
    assert.equal(settingProblem({ env: 'X', about: '', default: '5', number: {} }, '£12'), null)
  })

  test('check names a bad value and a name nothing reads, with the one it probably meant', () => {
    const p = checkSettings([spec], { AGENTARIUM_DIET: 'blok', AGENTARIUM_DEIT: 'off', AGENTARIUM_HOME: '/x', PATH: '/bin' })
    assert.deepEqual(p.map((x) => [x.env, x.problem, x.using]), [
      ['AGENTARIUM_DEIT', 'no part of agentarium reads it (did you mean AGENTARIUM_DIET?)', 'ignored'],
      ['AGENTARIUM_DIET', 'not one of block, warn, off', 'block'],
    ])
  })

  test('a number is checked against the bounds its helper applies, so doctor names a value the helper would ignore', () => {
    const p = checkSettings(declaredSettings(), { AGENTARIUM_COLANDER_MAX_LINES: '5', AGENTARIUM_PARROT_MIN: '60',
      AGENTARIUM_HOLDUP_MIN_TOKENS: '100', AGENTARIUM_BALLAST_MIN_TOKENS: '500' })
    assert.deepEqual(p.map((x) => [x.env, x.problem]), [['AGENTARIUM_BALLAST_MIN_TOKENS', 'below 1000'],
      ['AGENTARIUM_COLANDER_MAX_LINES', 'below 10'], ['AGENTARIUM_HOLDUP_MIN_TOKENS', 'below 500'], ['AGENTARIUM_PARROT_MIN', 'above 50']])
  })

  test('agentarium mods check passes on a clean environment and fails on a typo', (c) => {
    const t = useTemp(c)
    assert.equal(runScript('mods.ts', ['check'], { env: t.env() }).status, 0)
    const bad = runScript('mods.ts', ['check'], { env: t.env({ AGENTARIUM_GROUNDHOG: 'sometimes' }) })
    assert.equal(bad.status, 1)
    assert.match(bad.stdout, /AGENTARIUM_GROUNDHOG=sometimes: not one of block, interrupt, warn, off; using block/)
  })
})

describe('the repository checks', () => {
  test('lint is clean', () => {
    const p = runScript('lint.ts')
    assert.equal(p.status, 0, p.stdout)
  })

  test('build --out only empties a folder that is new, empty or an earlier build', async (c) => {
    const { replaceable, ROOT: root } = await import('../scripts/build.ts')
    const t = useTemp(c)
    assert.equal(replaceable(root), false, 'the repository')
    assert.equal(replaceable(join(root, '..')), false, 'a folder holding it')
    assert.equal(replaceable(join(root, 'docs')), false, 'a folder with other things in it')
    assert.equal(replaceable(t.home, '/nowhere', t.home), false, 'the home folder')
    assert.equal(replaceable(join(t.home, 'new'), '/nowhere', '/nobody'), true)
    for (const f of ['plugin.json', 'scripts/launch.mjs', 'agentarium/index.js']) {
      mkdirSync(join(t.home, 'dist', dirname(f)), { recursive: true })
      writeFileSync(join(t.home, 'dist', f), '')
    }
    assert.equal(replaceable(join(t.home, 'dist'), '/nowhere', '/nobody'), true, 'an earlier build')
    writeFileSync(join(t.mkdir('notes'), 'keep.md'), 'mine')
    const p = runScript('build.ts', ['--out', join(t.home, 'notes')], { env: t.env() })
    assert.equal(p.status, 1)
    assert.equal(readFileSync(join(t.home, 'notes', 'keep.md'), 'utf8'), 'mine')
  })

  test('toJs rewrites relative TypeScript imports, and nothing else', async () => {
    const { toJs } = await import('../scripts/build.ts')
    assert.equal(toJs(`import { a } from './a.ts'\nexport * from '../b/c.ts'\nimport './side.ts'\nconst m = () => import('./m.ts')\nimport x from 'node:fs'\n` +
      `const s = 'not ./this.ts'`),
    `import { a } from './a.js'\nexport * from '../b/c.js'\nimport './side.js'\nconst m = () => import('./m.js')\nimport x from 'node:fs'\nconst s = 'not ./this.ts'`)
  })

  test('the Claude Code hook file: one controller entry per event, matchers only where every step has one', async () => {
    const { entries } = await import('../scripts/build.ts')
    const cc = Object.fromEntries(entries('claude-code'))
    assert.equal(cc.PreToolUse.length, 1)
    assert.equal(cc.PreToolUse[0].matcher, null, 'groundhog wants every call')
    assert.equal(cc.PostToolUse[0].matcher, 'Read|Bash')
    assert.deepEqual(cc.Stop.map((e: { command: string }) => e.command), ['controller.ts turn_end claude-code', 'statusline.ts --message'])
  })
})
