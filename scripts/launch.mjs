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
// TypeScript itself. stdin, stdout and the exit code belong to the script it runs. If anything here
// fails (an older Node.js, an unwritable cache), the script runs exactly as `node script.ts` would.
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

async function main() {
  const name = process.argv[2]
  if (!name) {
    process.stderr.write('usage: node scripts/launch.mjs <script.ts> [args...]\n')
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
