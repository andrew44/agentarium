/** scripts/launch.mjs: compiled JavaScript cached between hook runs, never in the way when it can't be. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { describe, test } from 'node:test'

import { compiled, forgetCachedNode, tooOld } from '../scripts/launch.mjs'
import { SCRIPTS, useTemp, type TempEnv } from './helpers.ts'

const LAUNCH = join(SCRIPTS, 'launch.mjs')

/** A two-file TypeScript program: it imports a typed helper and prints its arguments, stdin and argv[1]. */
function probe(t: TempEnv): string {
  const dir = t.mkdir('probe')
  writeFileSync(join(dir, 'helper.ts'), "export const shout = (s: string): string => s.toUpperCase()\n")
  writeFileSync(join(dir, 'main.ts'), [
    "import { readFileSync } from 'node:fs'",
    "import { shout } from './helper.ts'",
    'type Out = { args: string[], stdin: string, me: string }',
    "const out: Out = { args: process.argv.slice(2).map(shout), stdin: readFileSync(0, 'utf8'), me: process.argv[1] }",
    'process.stdout.write(JSON.stringify(out))',
    'process.exitCode = 3',
  ].join('\n'))
  return join(dir, 'main.ts')
}

const run = (t: TempEnv, args: string[], env: Record<string, string | undefined> = {}, flags = ['--disable-warning=ExperimentalWarning']) =>
  spawnSync(process.execPath, [...flags, LAUNCH, ...args], { input: 'payload', encoding: 'utf8', env: t.env(env) as NodeJS.ProcessEnv })

describe('the launcher', () => {
  test('runs a script as node would: arguments, stdin, the exit code, and the script as argv[1]', (c) => {
    const t = useTemp(c)
    const main = probe(t)
    const p = run(t, [main, 'a', 'b c'])
    assert.equal(p.status, 3, p.stderr)
    assert.deepEqual(JSON.parse(p.stdout), { args: ['A', 'B C'], stdin: 'payload', me: main })
    assert.equal(p.stderr, '')
    assert.equal(readdirSync(join(t.home, '.agentarium', 'cache', 'js')).filter((f) => f.endsWith('.js')).length, 2, 'both files cached')
  })

  test('the second run is served from the cache; a changed file is compiled again', (c) => {
    const t = useTemp(c)
    const dir = t.mkdir('cache')
    const file = join(t.mkdir('src'), 'x.ts')
    writeFileSync(file, 'export const n: number = 1\n')
    assert.equal(compiled(file, dir, stripTypeScriptTypes).trim(), 'export const n         = 1')
    const boom = () => {
      throw new Error('compiled again')
    }
    assert.equal(compiled(file, dir, boom).trim(), 'export const n         = 1', 'a cache hit never compiles')
    writeFileSync(file, 'export const n: number = 22\n')
    utimesSync(file, new Date(), new Date(Date.now() + 5000))
    assert.throws(() => compiled(file, dir, boom), /compiled again/)
    assert.equal(compiled(file, dir, stripTypeScriptTypes).trim(), 'export const n         = 22')
  })

  test('AGENTARIUM_COMPILE_CACHE=off caches nothing and still runs', (c) => {
    const t = useTemp(c)
    const p = run(t, [probe(t), 'x'], { AGENTARIUM_COMPILE_CACHE: 'off' })
    assert.equal(p.status, 3, p.stderr)
    assert.deepEqual(JSON.parse(p.stdout).args, ['X'])
    assert.throws(() => readdirSync(join(t.home, '.agentarium', 'cache', 'js')))
  })

  test('an unwritable cache costs speed, never the run', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (c) => {
    const t = useTemp(c)
    const ro = join(t.home, 'ro')
    mkdirSync(ro)
    chmodSync(ro, 0o500)
    const p = run(t, [probe(t), 'y'], { AGENTARIUM_HOME: join(ro, 'nested') })
    assert.equal(p.status, 3, p.stderr)
    assert.deepEqual(JSON.parse(p.stdout).args, ['Y'])
  })

  test('a name without a folder is a script in scripts/, as run.sh passes it', (c) => {
    const t = useTemp(c)
    const p = run(t, ['controller.ts', 'explain', 'copilot'])
    assert.equal(p.status, 0, p.stderr)
    assert.match(p.stdout, /^prompt \(userPromptSubmitted\)/)
  })

  test('a hook through the launcher answers exactly as it does without it', (c) => {
    const t = useTemp(c)
    const payload = JSON.stringify({ session_id: 's', cwd: '/tmp', tool_name: 'Bash', tool_input: { command: 'ls -R /' } })
    const via = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', LAUNCH, 'controller.ts', 'tool_call', 'claude-code'],
      { input: payload, encoding: 'utf8', env: t.env() as NodeJS.ProcessEnv })
    const direct = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(SCRIPTS, 'controller.ts'), 'tool_call', 'claude-code'],
      { input: payload, encoding: 'utf8', env: t.env() as NodeJS.ProcessEnv })
    assert.equal(via.status, 0, via.stderr)
    assert.equal(via.stdout, direct.stdout)
    assert.equal(JSON.parse(via.stdout).hookSpecificOutput.permissionDecision, 'deny')
  })

  test('a Node.js older than 22.18 runs nothing, quietly, and forgets the cached path that named it', (c) => {
    assert.deepEqual(['v20.11.0', '22.17.1', '22.18.0', '24.1.0', '26.0.0'].map((v) => tooOld(v)), [true, true, false, false, false])
    const t = useTemp(c)
    const home = t.mkdir('ak')
    writeFileSync(join(home, 'node'), '/somewhere/else/node\n')
    forgetCachedNode(home)
    assert.ok(existsSync(join(home, 'node')), 'another Node.js is left alone')
    // this Node.js, made to say it is 20.11, as a stale ~/.agentarium/node would start it
    writeFileSync(join(home, 'node'), process.execPath.replaceAll('\\', '/') + '\n')
    const old = 'data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"20.11.0"}});' +
      'Object.defineProperty(process,"version",{value:"v20.11.0"})'
    const p = run(t, [probe(t), 'x'], { AGENTARIUM_HOME: home }, ['--disable-warning=ExperimentalWarning', '--import', old])
    assert.equal(p.status, 0, 'a hook never fails for it')
    assert.equal(p.stdout, '', 'the script did not run')
    assert.match(p.stderr, /^agentarium: Node\.js 22\.18\+ is needed, and this is v20\.11\.0\./)
    assert.ok(!existsSync(join(home, 'node')), 'the cached path named this one: forgotten, so run.sh looks again')
  })

  test('run.sh starts scripts through the launcher', () => {
    const sh = readFileSync(join(SCRIPTS, 'run.sh'), 'utf8')
    assert.equal(sh.match(/exec \S+ \$flags "\$launch" "\$script" "\$@"/g)?.length, 3)
  })
})
