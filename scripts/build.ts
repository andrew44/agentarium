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
 *                             anyone who wants standard JavaScript to vendor or inspect. DIR is replaced
 *                             whole, so it must be new, empty or an earlier build
 *   build.ts hooks            write the three hook files from the mod catalogue (scripts/mods.ts):
 *                             hooks/hooks.json (Claude Code), copilot-hooks.json, vscode-hooks.json
 *   build.ts hooks --check    exit 1 when a hook file is not what the catalogue gives (CI and the tests)
 *   build.ts assets           redraw docs/assets/statusline.svg from the status line's own --demo output,
 *                             so the README's picture is what the terminal really shows
 *
 * Env: AGENTARIUM_HOME (where the compile cache lives). Node.js 22.18+, built-ins only.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'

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

/** May `--out` empty this folder? It is deleted whole first, so only one that isn't there yet, is empty
 *  or holds an earlier build: never the repository, the home folder or a folder holding either. */
export function replaceable(out: string, root = ROOT, home = homedir()): boolean {
  const dir = resolve(out)
  const holds = (d: string, p: string) => p === d || p.startsWith(d.endsWith(sep) ? d : d + sep)
  if (holds(dir, resolve(root)) || holds(dir, resolve(home)) || dirname(dir) === dir) return false
  if (!existsSync(dir)) return true
  try {
    return !readdirSync(dir).length || ['plugin.json', join('scripts', 'launch.mjs'), join('agentarium', 'index.js')].every((f) => existsSync(join(dir, f)))
  } catch {
    return false                                       // a file, or a folder it can't read
  }
}

async function compileCmd(out: string | null): Promise<number> {
  if (out && !replaceable(out)) {
    process.stdout.write(`build: won't empty ${out}: it isn't new, empty or an earlier build. Pick another folder for --out.\n`)
    return 1
  }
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

// ---- the README's status line picture -----------------------------------------------------------

/** xterm's 256 colours as hex. */
function xterm(n: number): string {
  const base = ['#000000', '#cd0000', '#00cd00', '#cdcd00', '#0000ee', '#cd00cd', '#00cdcd', '#e5e5e5',
    '#7f7f7f', '#ff0000', '#00ff00', '#ffff00', '#5c5cff', '#ff00ff', '#00ffff', '#ffffff']
  const hex = (v: number) => v.toString(16).padStart(2, '0')
  if (n < 16) return base[n]
  if (n < 232) {
    const lv = [0, 95, 135, 175, 215, 255]
    const i = n - 16
    return `#${hex(lv[Math.floor(i / 36)])}${hex(lv[Math.floor(i / 6) % 6])}${hex(lv[i % 6])}`
  }
  const g = 8 + (n - 232) * 10
  return `#${hex(g)}${hex(g)}${hex(g)}`
}

type Run = { text: string, fg: string | null, bg: string | null, bold: boolean }

/** One line of ANSI-coloured text as runs of plain text with their colours. */
export function ansiRuns(line: string): Run[] {
  const runs: Run[] = []
  let fg: string | null = null
  let bg: string | null = null
  let bold = false
  for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
    const m = /^\x1b\[([0-9;]*)m$/.exec(part)
    if (!m) {
      if (part) runs.push({ text: part, fg, bg, bold })
      continue
    }
    const codes = m[1] ? m[1].split(';').map(Number) : [0]
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]
      if (c === 0) [fg, bg, bold] = [null, null, false]
      else if (c === 1) bold = true
      else if (c === 22) bold = false
      else if (c === 39) fg = null
      else if (c === 49) bg = null
      else if ((c === 38 || c === 48) && codes[i + 1] === 5) {
        const v = xterm(codes[i + 2])
        if (c === 38) fg = v
        else bg = v
        i += 2
      } else if ((c === 38 || c === 48) && codes[i + 1] === 2) {
        const v = `#${codes.slice(i + 2, i + 5).map((x) => x.toString(16).padStart(2, '0')).join('')}`
        if (c === 38) fg = v
        else bg = v
        i += 4
      }
    }
  }
  return runs
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** A terminal window holding `lines` (ANSI), as SVG. */
export function terminalSvg(lines: string[], title: string): string {
  const fs = 15
  const cw = 8.6                                       // one cell at 15px
  const lh = 26
  const top = 64
  const cols = Math.max(...lines.map((l) => [...l.replace(/\x1b\[[0-9;]*m/g, '')].length))
  const w = Math.ceil(Math.max(900, cols * cw + 64))
  const h = top + lines.length * lh + 18
  const mono = "ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,'Liberation Mono',monospace"
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title)}">`,
    `<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="14" fill="#16161e" stroke="#2a2b3a"/>`,
    `<path d="M14.5 0.5h${w - 29}a14 14 0 0 1 14 14v26h-${w - 1}v-26a14 14 0 0 1 14-14z" fill="#11111a"/>`,
    '<circle cx="24" cy="21" r="6" fill="#ff6378"/><circle cx="44" cy="21" r="6" fill="#fac448"/><circle cx="64" cy="21" r="6" fill="#40d68c"/>',
    `<text x="${w / 2}" y="26" text-anchor="middle" fill="#7c8298" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif" font-size="13">${esc(title)}</text>`]
  lines.forEach((line, row) => {
    const y = top + row * lh
    let col = 0
    const spans: string[] = []
    for (const r of ansiRuns(line)) {
      const x = 32 + col * cw
      if (r.bg) out.push(`<rect x="${x.toFixed(1)}" y="${y - fs + 1}" width="${(r.text.length * cw).toFixed(1)}" height="${fs + 6}" rx="3" fill="${r.bg}"/>`)
      const n = [...r.text].length
      // textLength pins each run to the grid, whatever monospace font the viewer has
      spans.push(`<tspan x="${x.toFixed(1)}" textLength="${(n * cw).toFixed(1)}" lengthAdjust="spacingAndGlyphs" fill="${r.fg ?? '#c0caf5'}"` +
        `${r.bold ? ' font-weight="700"' : ''}>${esc(r.text)}</tspan>`)
      col += n
    }
    if (spans.length) out.push(`<text y="${y}" font-family="${mono}" font-size="${fs}" xml:space="preserve">${spans.join('')}</text>`)
  })
  out.push('</svg>')
  return out.join('\n') + '\n'
}

function assetsCmd(): number {
  const { spawnSync } = process.getBuiltinModule('node:child_process') as typeof import('node:child_process')
  const p = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'scripts', 'statusline.ts'), '--demo', '--theme', 'dark'],
    { encoding: 'utf8', env: { ...process.env, AGENTARIUM_CURRENCY: 'GBP', NO_COLOR: undefined, AGENTARIUM_ASCII: undefined } })
  const lines = p.stdout.split('\n').filter((l) => !l.startsWith('theme:'))
  while (lines.length && !lines[0].trim()) lines.shift()
  while (lines.length && !lines.at(-1)!.trim()) lines.pop()
  const svg = terminalSvg(lines, 'agentarium status line · fresh → busy → wrap up, then the forecast row: warm, and gone cold')
  writeFileSync(join(ROOT, 'docs', 'assets', 'statusline.svg'), svg)
  process.stdout.write(`wrote docs/assets/statusline.svg (${lines.length} lines)\n`)
  return 0
}

export async function main(argv: string[]): Promise<number> {
  if (argv[0] === 'hooks') return hooksCmd(argv.includes('--check'))
  if (argv[0] === 'assets') return assetsCmd()
  const i = argv.indexOf('--out')
  return compileCmd(i >= 0 && argv[i + 1] ? argv[i + 1] : null)
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
