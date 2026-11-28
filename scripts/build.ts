#!/usr/bin/env node
/**
 * agentarium / build: the build steps, none of which a user needs to run.
 *
 * agentarium is TypeScript run by Node.js. There is nothing to compile before it runs: the launcher
 * (scripts/launch.mjs) compiles each file on first use with Node's own compiler and caches the result.
 * These steps exist for the repository and its CI:
 *
 *   build.ts                  compile every .ts file the way the launcher does: a file that doesn't
 *                             compile (syntax Node.js can't strip) fails here, not in a hook. Fills the
 *                             compile cache as it goes, so the first hook run after an update is fast.
 *   build.ts --out DIR        also write the compiled tree as plain JavaScript (agentarium/ and scripts/,
 *                             relative .ts imports rewritten to .js, with the data files they read), for
 *                             anyone who wants standard JavaScript to vendor or inspect
 *   build.ts hooks            write the three hook files from the mod catalogue (scripts/mods.ts):
 *                             hooks/hooks.json (Claude Code), copilot-hooks.json, vscode-hooks.json
 *   build.ts hooks --check    exit 1 when a hook file is not what the catalogue gives (CI and the tests)
 *
 * Env: AGENTARIUM_HOME (where the compile cache lives). Node.js 22.18+, built-ins only.
 */
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'

import { HOOK_EVENTS, stepsFor, type HookEvent, type ModDefinition, type Platform } from '../agentarium/core/index.ts'
import type { ToolKind } from '../agentarium/engine/evidence.ts'
import { getAdapter } from '../agentarium/platform/registry.ts'
import { isMain, type Obj } from '../agentarium/util.ts'
import { MODS } from './mods.ts'

export const ROOT = join(import.meta.dirname, '..')

// ---- hook files ---------------------------------------------------------------------------------

/** Seconds each event's controller run may take. One process now runs what were several in parallel,
 *  so the events with transcript work (turn end, session end) get room for all of it. */
export const TIMEOUTS: Record<HookEvent, number> = { session_start: 30, prompt: 30, tool_call: 15, tool_result: 15, subagent_end: 20,
  compact: 20, notification: 10, turn_end: 60, session_end: 60 }

/** The node launch for PowerShell: the cached Node.js path, else `node` on PATH. */
const PS_NODE = '$n = Get-Content "$HOME/.agentarium/node" -ErrorAction SilentlyContinue | Select-Object -First 1; if (-not $n) { $n = "node" }; ' +
  '& $n --disable-warning=ExperimentalWarning'

type Entry = { command: string, matcher: string | null, timeout: number }

/** What one platform's hook file needs: per native event, the entries to run (the controller, and the
 *  scripts that run in a process of their own). */
export function entries(platform: Platform, mods: readonly ModDefinition[] = MODS): [string, Entry[]][] {
  const adapter = getAdapter(platform)
  const out: [string, Entry[]][] = []
  for (const event of HOOK_EVENTS) {
    if (!adapter.hasEvent(event)) continue
    const all = stepsFor(mods, event, adapter, undefined, { inProcess: false }).steps
    const inProcess = all.filter((s) => !s.sub.process)
    const list: Entry[] = []
    if (inProcess.length) {
      list.push({ command: `controller.ts ${event} ${platform}`, matcher: matcher(platform, inProcess.map((s) => s.sub)),
        timeout: Math.max(TIMEOUTS[event], ...inProcess.map((s) => s.sub.timeout ?? 0)) })
    }
    for (const s of all.filter((x) => x.sub.process)) {
      list.push({ command: `${s.mod.id}.ts ${s.sub.process}`, matcher: matcher(platform, [s.sub]), timeout: s.sub.timeout ?? 10 })
    }
    if (list.length) out.push([adapter.nativeEvents[event]!, list])
  }
  return out
}

/** A Claude Code matcher covering every subscription (null: one of them wants every call). */
function matcher(platform: Platform, subs: { kinds?: readonly ToolKind[], match?: string }[]): string | null {
  if (platform !== 'claude-code') return null                         // Copilot and VS Code hook files have no matchers
  const names = new Set<string>()
  for (const s of subs) {
    if (!s.kinds && !s.match) return null
    for (const k of s.kinds ?? []) for (const n of getAdapter(platform).toolNames(k)) names.add(n)
    for (const n of s.match?.split('|') ?? []) names.add(n.trim())
  }
  return [...names].join('|')
}

export function claudeHooks(mods = MODS): Obj {
  const current = readJson(join(ROOT, 'hooks', 'hooks.json'))
  const hooks: Obj = {}
  for (const [event, list] of entries('claude-code', mods)) {
    hooks[event] = list.map((e) => ({ ...(e.matcher ? { matcher: e.matcher } : {}),
      hooks: [{ type: 'command', command: `sh "\${CLAUDE_PLUGIN_ROOT}/scripts/run.sh" ${e.command}`, timeout: e.timeout }] }))
  }
  return { modules: current?.modules ?? ['./band.tsx'], hooks }
}

export function copilotHooks(mods = MODS): Obj {
  const hooks: Obj = {}
  for (const [event, list] of entries('copilot', mods)) {
    hooks[event] = list.map((e) => ({ type: 'command', bash: `sh scripts/run.sh ${e.command}`,
      powershell: `${PS_NODE} scripts\\launch.mjs ${e.command}`, timeoutSec: e.timeout }))
  }
  return { version: 1, hooks }
}

export function vscodeHooks(mods = MODS): Obj {
  const hooks: Obj = {}
  for (const [event, list] of entries('vscode', mods)) {
    hooks[event] = list.map((e) => ({ type: 'command', command: `sh "\${AGENTARIUM_ROOT}/scripts/run.sh" ${e.command}`,
      windows: `${PS_NODE} "\${AGENTARIUM_ROOT}/scripts/launch.mjs" ${e.command}`, timeout: e.timeout }))
  }
  return { hooks }
}

function readJson(path: string): Obj | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** Each hook file and what the catalogue says it should hold, as the text written. */
export function hookFiles(): [string, string][] {
  const text = (v: Obj) => JSON.stringify(v, null, 2) + '\n'
  return [[join(ROOT, 'hooks', 'hooks.json'), text(claudeHooks())], [join(ROOT, 'copilot-hooks.json'), text(copilotHooks())],
    [join(ROOT, 'vscode-hooks.json'), text(vscodeHooks())]]
}

function hooksCmd(check: boolean): number {
  let stale = 0
  for (const [path, want] of hookFiles()) {
    let have = ''
    try {
      have = readFileSync(path, 'utf8')
    } catch {
      // missing: stale
    }
    if (have === want) continue
    stale++
    if (check) process.stdout.write(`${relative(ROOT, path)} is out of date: run node scripts/build.ts hooks\n`)
    else {
      writeFileSync(path, want)
      process.stdout.write(`wrote ${relative(ROOT, path)}\n`)
    }
  }
  if (!stale) process.stdout.write('hook files match the catalogue\n')
  return check && stale ? 1 : 0
}

// ---- compiling ----------------------------------------------------------------------------------

/** Every .ts file under the folders that run (tests and type declarations aside). */
export function sources(): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) out.push(p)
    }
  }
  walk(join(ROOT, 'agentarium'))
  walk(join(ROOT, 'scripts'))
  return out.sort()
}

/** Relative `.ts` specifiers (static, dynamic and re-exports) as `.js`, for a tree Node.js runs as plain JavaScript. */
export const toJs = (js: string) =>
  js.replace(/(\bfrom\s*['"]|\bimport\s*\(\s*['"]|\bimport\s+['"])(\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1$2.js$3')

async function compileCmd(out: string | null): Promise<number> {
  const { compiled } = await import('./launch.mjs')
  const cache = join(process.env.AGENTARIUM_HOME || join(homedir(), '.agentarium'), 'cache', 'js')
  const files = sources()
  const failed: string[] = []
  const t0 = performance.now()
  if (out) rmSync(out, { recursive: true, force: true })
  for (const f of files) {
    let js: string
    try {
      js = compiled(f, cache, stripTypeScriptTypes)
    } catch (e) {
      failed.push(`${relative(ROOT, f)}: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}`)
      continue
    }
    if (out) {
      const dest = join(out, relative(ROOT, f)).replace(/\.ts$/, '.js')
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, toJs(js))
    }
  }
  if (out) {
    for (const keep of ['plugin.json', 'package.json', 'data', 'dashboard']) {
      cpSync(join(ROOT, keep), join(out, keep), { recursive: true })
    }
    cpSync(join(ROOT, 'scripts', 'launch.mjs'), join(out, 'scripts', 'launch.mjs'))
  }
  for (const f of failed) process.stdout.write(`does not compile: ${f}\n`)
  const kb = Math.round(files.reduce((a, f) => a + statSync(f).size, 0) / 1024)
  process.stdout.write(`compiled ${files.length - failed.length} of ${files.length} files (${kb} KB of TypeScript) in ` +
    `${Math.round(performance.now() - t0)} ms${out ? `, JavaScript in ${out}` : ''}; cache: ${cache}\n`)
  return failed.length ? 1 : 0
}

export async function main(argv: string[]): Promise<number> {
  if (argv[0] === 'hooks') return hooksCmd(argv.includes('--check'))
  const i = argv.indexOf('--out')
  return compileCmd(i >= 0 && argv[i + 1] ? argv[i + 1] : null)
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
