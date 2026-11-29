/** End-to-end through the real hook command, as each platform runs it. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import { assistant, ROOT, runScript, useTemp, user, writeTranscript, type TempEnv, hookCommands, subscribed } from './helpers.ts'

function runOk(t: TempEnv, mode: string, source: string, payload: unknown, env = {}) {
  const p = t.hook(mode, source, payload, env)
  assert.equal(p.status, 0, p.stderr)
  assert.equal(p.stdout, '', 'hooks must print nothing')
  assert.equal(p.stderr, '')
  return p
}

describe('hook runs', () => {
  test('claude code flow', (c) => {
    const t = useTemp(c)
    const path = writeTranscript(t.home, 's', [
      user('why is the p99 latency up in grafana? check the loki logs'),
      assistant('m1', [['mcp__grafana__query', {}], ['Bash', { command: 'kubectl logs api-1' }]]),
      user('<command-name>/grafana-triage</command-name>'),
      { type: 'system', content: 'Skills:\n- grafana-triage: Investigate dashboards and alerts for incidents' },
    ])
    runOk(t, 'prompt', 'claude-code', { session_id: 's', cwd: '/x', prompt: 'check the grafana dashboard' })
    runOk(t, 'finalize', 'claude-code', { session_id: 's', cwd: '/x', hook_event_name: 'SessionEnd', transcript_path: path })
    const r = t.session('s')!
    // Regression values for this transcript.
    assert.deepEqual([r.label, r.opex_score, r.capex_score, r.prompt_count], ['opex', 28, 0, 2])
    assert.deepEqual([r.total_tokens, r.skill_opex], [1160, 1])
    assert.deepEqual(JSON.parse(r.skills), ['grafana-triage'])
  })

  test('copilot flow', (c) => {
    const t = useTemp(c)
    const sid = '3f1c-copilot'
    runOk(t, 'prompt', 'copilot', { sessionId: sid, timestamp: 1, cwd: '/x', prompt: 'add a cli command to export the report' })
    runOk(t, 'tool', 'copilot', { sessionId: sid, timestamp: 2, cwd: '/x', toolName: 'edit',
      toolArgs: JSON.stringify({ path: 'cli.py' }), toolResult: { resultType: 'success' } })
    runOk(t, 'finalize', 'copilot', { sessionId: sid, timestamp: 3, cwd: '/x', reason: 'complete' })
    const r = t.session(sid)!
    assert.deepEqual([r.source, r.label, r.capex_score, r.prompt_count], ['copilot', 'capex', 10, 1])
    assert.equal(r.total_tokens, null)
    assert.deepEqual(t.rows('SELECT tool, kind FROM tool_events WHERE session_id=?', sid), [{ tool: 'edit', kind: 'code_edit' }])
  })

  test('finalize is idempotent', (c) => {
    const t = useTemp(c)
    runOk(t, 'prompt', 'copilot', { sessionId: 'idem', prompt: 'check the grafana dashboard' })
    runOk(t, 'tool', 'copilot', { sessionId: 'idem', toolName: 'bash', toolArgs: { command: 'kubectl logs x' } })
    runOk(t, 'finalize', 'copilot', { sessionId: 'idem' })
    const first = t.session('idem')!.opex_score
    runOk(t, 'finalize', 'copilot', { sessionId: 'idem' })
    assert.equal(t.session('idem')!.opex_score, first)
  })

  test('bad input never blocks', (c) => {
    const t = useTemp(c)
    for (const payload of ['', 'not json', '[1,2]', '{}']) {
      for (const mode of ['prompt', 'tool', 'finalize']) {
        for (const src of ['claude-code', 'copilot', 'vscode', 'unknown']) runOk(t, mode, src, payload)
      }
    }
  })

  test('capabilities command', (c) => {
    const t = useTemp(c)
    const data = JSON.parse(t.hook('capabilities', '', '').stdout)
    assert.deepEqual(new Set(Object.keys(data)), new Set(['claude-code', 'copilot', 'vscode']))
    assert.equal(data.copilot.capabilities.token_usage.level, 'none')
    assert.equal(data.vscode.capabilities.token_usage.level, 'none')
  })
})

describe('a new session, before Claude Code has written its transcript', () => {
  // Claude Code writes the transcript in the background: a session's first hooks can name a file that isn't there yet
  test('every event runs without an error in the log', (c) => {
    const t = useTemp(c)
    const cwd = t.mkdir('repo')
    const base = { session_id: 'new', cwd, transcript_path: join(t.home, 'not-written-yet.jsonl') }
    const events: [string, object][] = [
      ['prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'fix the failing login test in src/auth/login.ts' }],
      ['tool_call', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } }],
      ['tool_call', { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(cwd, 'CLAUDE.md'), old_string: 'a', new_string: 'b' } }],
      ['turn_end', { hook_event_name: 'Stop' }],
      ['session_end', { hook_event_name: 'SessionEnd', reason: 'exit' }],
    ]
    for (const [event, payload] of events) {
      const p = runScript('controller.ts', [event, 'claude-code'], { input: JSON.stringify({ ...base, ...payload }), env: t.env() })
      assert.equal(p.status, 0, p.stderr)
      assert.equal(p.stderr, '')
    }
    assert.ok(!existsSync(t.db + '.err'), existsSync(t.db + '.err') ? readFileSync(t.db + '.err', 'utf8') : '')
  })
})

describe('the data folder', () => {
  test('AGENTARIUM_HOME moves the database too, unless AGENTARIUM_DB says otherwise', (c) => {
    const t = useTemp(c)
    const home = join(t.home, 'elsewhere')
    const env = t.env({ AGENTARIUM_HOME: home })
    delete env.AGENTARIUM_DB
    const p = runScript('till.ts', ['prompt', 'claude-code'], { input: JSON.stringify({ session_id: 's', cwd: '/x', prompt: 'fix the login bug' }), env })
    assert.equal(p.status, 0, p.stderr)
    assert.ok(existsSync(join(home, 'till.db')), 'the hook wrote to $AGENTARIUM_HOME/till.db')
    assert.ok(runScript('cli.ts', [], { env }).stdout.includes(join(home, 'till.db')), 'and the overview finds it there')
  })
})

describe('hook config', () => {
  test('hook files run the controller with a real event, and till is wired where it records', async () => {
    const { HOOK_EVENTS } = await import('../agentarium/core/index.ts')
    for (const file of ['hooks/hooks.json', 'copilot-hooks.json', 'vscode-hooks.json'] as const) {
      for (const c of hookCommands(file)) {
        const [script, event] = c.replaceAll('"', '').split(/\s+/)
        if (script === 'controller.ts') assert.ok((HOOK_EVENTS as readonly string[]).includes(event), c)
      }
    }
    assert.ok(await subscribed('till', 'tool_result', 'copilot', 'tool'), 'copilot postToolUse not wired')
    assert.ok(await subscribed('till', 'session_end', 'copilot', 'finalize') && await subscribed('till', 'turn_end', 'claude-code', 'finalize'))
    assert.ok(!(await subscribed('till', 'tool_result', 'claude-code')), 'Claude Code reads its transcript instead')
  })

  test('the hook files are what the catalogue generates', () => {
    const p = runScript('build.ts', ['hooks', '--check'])
    assert.equal(p.status, 0, p.stdout + p.stderr)
  })
})

describe('every generated hook command, end to end', { skip: process.platform === 'win32' && 'needs a POSIX sh; Windows CI runs the hooks through Git Bash' }, () => {
  // Each command exactly as the platform runs it (through scripts/run.sh), with input no hook should choke on.
  test('exits 0 and prints nothing or one JSON object, on every platform', (c) => {
    const t = useTemp(c)
    for (const file of ['hooks/hooks.json', 'copilot-hooks.json', 'vscode-hooks.json'] as const) {
      for (const cmd of hookCommands(file)) {
        const args = cmd.replaceAll('"', '').split(/\s+/)
        for (const input of ['', 'not json', '{}', JSON.stringify({ session_id: 'e2e', sessionId: 'e2e', cwd: t.home })]) {
          const p = spawnSync('sh', [join(ROOT, 'scripts', 'run.sh'), ...args], { input, encoding: 'utf8', env: t.env() as NodeJS.ProcessEnv, timeout: 30_000 })
          assert.equal(p.status, 0, `${file}: ${cmd} <<< ${input}\n${p.stderr}`)
          assert.equal(p.stderr, '', `${file}: ${cmd}`)
          if (p.stdout.trim()) assert.ok(typeof JSON.parse(p.stdout) === 'object', `${file}: ${cmd} printed ${p.stdout}`)
        }
      }
    }
  })
})
