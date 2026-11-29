// agentarium / launch: run one of agentarium's TypeScript scripts with the compiled JavaScript cached.
//
//   node scripts/launch.mjs <script.ts> [args...]      (scripts/run.sh and the PowerShell hooks call this)
//
// Node.js 22.18+ runs TypeScript itself by stripping the types, but it starts its type stripper in every
// process, and that alone costs about 60-80 ms: more than the hook's own work. A hook is a fresh process
// each time, so this compiles each .ts file once with Node's own compiler (module.stripTypeScriptTypes,
// the same transform `node file.ts` applies), keeps the JavaScript in ~/.agentarium/cache/js, keyed by
// the file's path, size, modification time and the Node.js version, and serves it from there next time.
// Nothing is compiled ahead, nothing is committed and nothing is installed: a changed file is a new key.
//
// It is the one JavaScript file in agentarium: it is what makes loading TypeScript cheap, so it can't be
// TypeScript itself. stdin, stdout and the exit code belong to the script it runs. If the cache can't
// work (an unwritable folder, a Node.js without the APIs), the script runs exactly as `node script.ts`
// would. A Node.js older than 22.18 runs nothing: it says so on stderr, exits 0 so no hook fails, and
// forgets ~/.agentarium/node if that names it, so scripts/run.sh finds a working one next time.
//
// Env: AGENTARIUM_COMPILE_CACHE  on (default) | off: let Node.js strip the types on every run
//      AGENTARIUM_HOME           where the cache lives (default ~/.agentarium)
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const PRUNE_DAYS = 14

/** The cache folder, or null when caching is off or can't work on this Node.js. */
function cacheDir() {
  if ((process.env.AGENTARIUM_COMPILE_CACHE ?? 'on').trim().toLowerCase() === 'off') return null
  if (typeof nodeModule.registerHooks !== 'function' || typeof nodeModule.stripTypeScriptTypes !== 'function') return null
  return join(process.env.AGENTARIUM_HOME || join(homedir(), '.agentarium'), 'cache', 'js')
}

/** Delete cached files nobody has rewritten for a fortnight (each source change leaves its old copy behind). */
function prune(dir) {
  const cutoff = Date.now() - PRUNE_DAYS * 86_400_000
  for (const f of readdirSync(dir)) {
    try {
      if (statSync(join(dir, f)).mtimeMs < cutoff) unlinkSync(join(dir, f))
    } catch {
      // another process took it
    }
  }
}

/** The JavaScript for one .ts file: from the cache, or compiled and cached now. Null: let Node.js do it. */
export function compiled(path, dir, strip = nodeModule.stripTypeScriptTypes) {
  const st = statSync(path)
  const key = createHash('sha1').update(`${path}\0${st.size}\0${st.mtimeMs}\0${process.version}`).digest('hex')
  const out = join(dir, `${key}.js`)
  try {
    return readFileSync(out, 'utf8')
  } catch {
    // not cached yet
  }
  const js = strip(readFileSync(path, 'utf8'), { mode: 'strip' })
  try {
    mkdirSync(dir, { recursive: true })
    const tmp = `${out}.${process.pid}.tmp`
    writeFileSync(tmp, js)
    renameSync(tmp, out)                           // whole or not at all: hooks run side by side
    if (Math.random() < 0.02) prune(dir)
  } catch {
    // an unwritable cache only costs speed
  }
  return js
}

/** Silence the "experimental" notes for the two APIs used here: hooks must keep stderr clean. */
function quietly(fn) {
  const emit = process.emitWarning
  process.emitWarning = function (warning, ...rest) {
    const text = typeof warning === 'string' ? warning : warning?.message
    if (/stripTypeScriptTypes|registerHooks|Type Stripping/i.test(String(text))) return
    return emit.call(process, warning, ...rest)
  }
  try {
    return fn()
  } finally {
    process.emitWarning = emit
  }
}

export function install(dir) {
  quietly(() => nodeModule.registerHooks({
    load(url, context, next) {
      if (!url.startsWith('file:') || !url.endsWith('.ts') || url.endsWith('.d.ts')) return next(url, context)
      try {
        const source = quietly(() => compiled(fileURLToPath(url), dir))
        return { format: 'module', source, shortCircuit: true }
      } catch {
        return next(url, context)                  // let Node.js report the problem in its own words
      }
    },
  }))
}

/** Is this Node.js older than 22.18 (no type stripping by default, no node:sqlite without a flag)? */
export function tooOld(version = process.versions.node) {
  const [a, b] = String(version).replace(/^v/, '').split('.').map(Number)
  return a < 22 || (a === 22 && b < 18)
}

/** Forget ~/.agentarium/node when it names this Node.js, so scripts/run.sh looks for another next time. */
export function forgetCachedNode(home = process.env.AGENTARIUM_HOME || join(homedir(), '.agentarium')) {
  const file = join(home, 'node')
  try {
    const cached = readFileSync(file, 'utf8').split(/\r?\n/)[0].trim()
    if (cached && real(cached) === real(process.execPath)) unlinkSync(file)
  } catch {
    // nothing cached
  }
}

async function main() {
  const name = process.argv[2]
  if (!name) {
    process.stderr.write('usage: node scripts/launch.mjs <script.ts> [args...]\n')
    return
  }
  // run.sh trusts the Node.js it cached, which can since have become an older one (a downgrade, another
  // version linked in its place). Every hook would then crash: forget it and step aside, exit code 0.
  if (tooOld()) {
    forgetCachedNode()
    process.stderr.write(`agentarium: Node.js 22.18+ is needed, and this is ${process.version}. Run the installer to get a ` +
      'private copy: curl -fsSL https://raw.githubusercontent.com/andrew44/agentarium/main/install.sh | sh\n')
    return
  }
  const script = isAbsolute(name) ? name : resolve(here, name)
  const dir = cacheDir()
  if (dir) {
    try {
      install(dir)
    } catch {
      // run uncached
    }
  }
  process.argv.splice(1, 2, script)                // the script sees itself as the one node started
  await import(pathToFileURL(script).href)
}

const real = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) await main()
