#!/usr/bin/env node
/**
 * agentarium / lint: the repository's own rules, checked (.github/copilot-instructions.md).
 *
 *   node scripts/lint.ts            every check; exit 1 on a problem (npm run lint)
 *   node scripts/lint.ts --json     the problems as JSON
 *
 * Prose (Markdown, and comments in the code):
 *   dash        no em dash, no en dash used as punctuation (a range such as £0.55–£2.90 is fine), and in
 *               Markdown no spaced hyphen standing in for one
 *   spelling    UK English: optimise, behaviour, analyse, organisation, catalogue ...
 *   filler      none of the words the house style rules out (seamless, leverage, delve, powerful ...)
 *   pattern     no "not just X", and in Markdown no italic hook question ("*Should that be a file?* Pauses ...")
 * Code:
 *   frontmatter every SKILL.md starts with name and description, and no plain YAML value holds ": " or " #"
 *               (YAML reads those as a mapping or a comment: write the text as a block, description: >-)
 *   header      every script and module starts with a doc comment saying what it is for
 *   settings    every AGENTARIUM_* name the code reads is declared (scripts/mods.ts, agentarium/core/settings.ts)
 *               and documented in docs/configuration.md, and a number read with PolicyEngine.threshold() is
 *               declared with the bounds that call applies (or `agentarium doctor` passes a value it ignores)
 *   catalogue   the mods validate, and each one's module exports the handlers it subscribes
 *   hooks       the hook files match the catalogue (node scripts/build.ts hooks)
 *   deps        no runtime dependencies in package.json
 *   python      no Python: nothing agentarium runs needs it
 * Node.js 22.18+, built-ins only. Nothing here is a hook.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { OTHER_NAMES, SHARED_SETTINGS, validate, type SettingSpec } from '../agentarium/core/index.ts'
import { isMain } from '../agentarium/util.ts'
import { hookFiles, ROOT } from './build.ts'
import { declaredSettings, MODS } from './mods.ts'

export type Problem = { file: string, line: number, rule: string, message: string }

// The house style's UK spellings: the US stem and its fix. Words in `code`, URLs and the names listed
// in KEEP (other products' own labels) are left alone.
const SPELLING: [RegExp, string][] = [
  [/\b(optimiz)(e|es|ed|ing|ation|ations|er)?\b/gi, 'optimis'], [/\b(behavior)(s|al)?\b/gi, 'behaviour'],
  [/\b(analyz)(e|es|ed|ing|er)?\b/gi, 'analys'], [/\b(organiz)(e|es|ed|ing|ation|ations)?\b/gi, 'organis'],
  [/\b(catalog)(s)?\b/gi, 'catalogue'], [/\b(favorit)(e|es)\b/gi, 'favourit'], [/\b(colorful)\b/gi, 'colourful'],
  [/\b(initializ)(e|es|ed|ing|ation)?\b/gi, 'initialis'], [/\b(customiz)(e|es|ed|ing|ation)?\b/gi, 'customis'],
  [/\b(prioritiz)(e|es|ed|ing)?\b/gi, 'prioritis'], [/\b(minimiz)(e|es|ed|ing)?\b/gi, 'minimis'],
  [/\b(summariz)(e|es|ed|ing)?\b/gi, 'summaris'], [/\b(normaliz)(e|es|ed|ing|ation)?\b/gi, 'normalis'],
  [/\b(recogniz)(e|es|ed|ing)?\b/gi, 'recognis'], [/\b(utiliz)(e|es|ed|ing|ation)?\b/gi, 'utilis'],
  [/\b(visualiz)(e|es|ed|ing|ation)?\b/gi, 'visualis'], [/\b(standardiz)(e|es|ed|ing|ation)?\b/gi, 'standardis'],
  [/\b(labeled|labeling)\b/gi, 'labelled'], [/\b(canceled|canceling)\b/gi, 'cancelled'], [/\b(modeling)\b/gi, 'modelling'],
]
const KEEP = new Set(['customize'])               // the Copilot app's own button label
const FILLER = /\b(delve|delves|seamless(ly)?|robust|leverag(e|es|ed|ing)|comprehensive|cutting-edge|game-changer|empower(s|ed)?|streamlin(e|es|ed|ing)|elevat(e|es|ed|ing)|powerful|unlock(s|ed|ing)?)\b/gi

/** Markdown files people read, and the files whose comments count as prose. */
function files(): { md: string[], code: string[] } {
  const md: string[] = [join(ROOT, 'README.md'), join(ROOT, 'CONTRIBUTING.md'), join(ROOT, 'CLAUDE.md')]
  const code: string[] = []
  const walk = (dir: string, into: string[], ext: RegExp) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, into, ext)
      else if (ext.test(e.name)) into.push(p)
    }
  }
  walk(join(ROOT, 'docs'), md, /\.md$/)
  walk(join(ROOT, 'skills'), md, /\.md$/)
  for (const d of ['agentarium', 'scripts', 'hooks', 'tests', 'types']) walk(join(ROOT, d), code, /\.(ts|tsx|mjs)$/)
  return { md: md.filter((f) => { try { readFileSync(f); return true } catch { return false } }), code }
}

/** The prose of a line: inline code and URLs taken out. */
const prose = (line: string) => line.replace(/`[^`]*`/g, 'x').replace(/https?:\/\/\S+/g, '').replace(/\]\([^)]*\)/g, ']')

function checkProse(file: string, lines: [number, string][], out: Problem[], markdown = false): void {
  for (const [n, raw] of lines) {
    const line = prose(raw)
    if (line.includes('—')) out.push({ file, line: n, rule: 'dash', message: 'em dash: use a colon, a comma, brackets or a full stop' })
    // a spaced hyphen standing in for a dash (a list item's leading "- " is fine)
    if (markdown && /[\w)"'.] - [\w("'`]/.test(line)) out.push({ file, line: n, rule: 'dash', message: 'a spaced hyphen used as a dash: use a colon, a comma, brackets or a full stop' })
    if (/\s–|–\s/.test(line)) out.push({ file, line: n, rule: 'dash', message: 'en dash as punctuation: use a colon, a comma, brackets or a full stop' })
    for (const [re, fix] of SPELLING) {
      for (const m of line.matchAll(re)) {
        if (KEEP.has(m[0].toLowerCase())) continue
        out.push({ file, line: n, rule: 'spelling', message: `${m[0]}: UK English (${fix}...)` })
      }
    }
    for (const m of line.matchAll(FILLER)) out.push({ file, line: n, rule: 'filler', message: `${m[0]}: say what it does instead` })
    if (/\b(not|n't) just\b/i.test(line)) out.push({ file, line: n, rule: 'pattern', message: '"not just X": say what it does' })
    if (markdown && /(^|\| )\*[A-Z][^*|]{3,90}\?\* /.test(raw)) out.push({ file, line: n, rule: 'pattern', message: 'an italic hook question: start with what it does' })
  }
}

/** The comment lines of a code file, numbered. */
function comments(text: string): [number, string][] {
  const out: [number, string][] = []
  let block = false
  text.split('\n').forEach((l, i) => {
    const t = l.trim()
    if (block || t.startsWith('/*')) {
      out.push([i + 1, t])
      if (t.includes('*/')) block = false
      else block = true
    } else {
      const c = l.indexOf('// ')
      if (c >= 0 && !/['"`]/.test(l.slice(0, c).replace(/'[^']*'|"[^"]*"|`[^`]*`/g, ''))) out.push([i + 1, l.slice(c)])
    }
  })
  return out
}

function checkFrontmatter(md: string[], out: Problem[]): void {
  for (const f of md.filter((x) => x.endsWith('SKILL.md'))) {
    const m = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(f, 'utf8'))
    if (!m || !/^name: /m.test(m[1]) || !/^description: /m.test(m[1])) {
      out.push({ file: f, line: 1, rule: 'frontmatter', message: 'starts with ---, name: and description:' })
      continue
    }
    m[1].split('\n').forEach((l, i) => {
      const kv = /^([a-z-]+):[ \t]+(.*)$/.exec(l)
      if (!kv || /^[>|"'\[{]/.test(kv[2])) return
      if (/: | #/.test(kv[2])) out.push({ file: f, line: i + 2, rule: 'frontmatter', message: `${kv[1]}: a plain YAML value can't hold ": " or " #" (use ${kv[1]}: >- and the text on the next lines)` })
    })
  }
}

function checkHeaders(code: string[], out: Problem[]): void {
  for (const f of code) {
    const rel = relative(ROOT, f).replaceAll('\\', '/')
    if (!/^(agentarium|scripts)\//.test(rel) || rel.endsWith('.d.mts')) continue
    const text = readFileSync(f, 'utf8').replace(/^#!.*\n/, '')
    if (!/^\s*(\/\*\*|\/\/)/.test(text)) out.push({ file: f, line: 1, rule: 'header', message: 'start with a doc comment: what it is for, its usage and its settings' })
  }
}

function checkSettings(code: string[], out: Problem[]): void {
  const declared = new Set([...declaredSettings(), ...SHARED_SETTINGS].map((s) => s.env))
  const known = new Set([...declared, ...OTHER_NAMES])
  const docs = readFileSync(join(ROOT, 'docs', 'configuration.md'), 'utf8')
  const seen = new Map<string, [string, number]>()
  for (const f of code) {
    const rel = relative(ROOT, f).replaceAll('\\', '/')
    if (!/^(agentarium|scripts|hooks)\//.test(rel)) continue
    readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
      if (/^\s*(\*|\/\/)/.test(l)) return                                // a comment may name a typo on purpose
      for (const m of l.matchAll(/\bAGENTARIUM_[A-Z0-9_]*[A-Z0-9]\b/g)) if (!seen.has(m[0])) seen.set(m[0], [f, i + 1])
    })
  }
  for (const [name, [f, n]] of seen) {
    if (!known.has(name)) out.push({ file: f, line: n, rule: 'settings', message: `${name} is read but not declared (scripts/mods.ts or agentarium/core/settings.ts)` })
  }
  for (const name of known) {
    if (!docs.includes(name)) out.push({ file: join(ROOT, 'docs', 'configuration.md'), line: 1, rule: 'settings', message: `${name} is not documented` })
  }
  const specs = new Map<string, SettingSpec>([...declaredSettings(), ...SHARED_SETTINGS].map((s) => [s.env, s]))
  const range = (b: { min?: number, max?: number }) => `${b.min ?? '-'} to ${b.max ?? '-'}`
  for (const f of code) {
    if (!/^(agentarium|scripts)\//.test(relative(ROOT, f).replaceAll('\\', '/'))) continue
    const text = readFileSync(f, 'utf8')
    for (const m of text.matchAll(/\bthreshold\(\s*'(AGENTARIUM_[A-Z0-9_]+)'\s*,[^,{]+,\s*\{([^}]*)\}/g)) {
      const bound = (k: string) => {
        const b = new RegExp(String.raw`\b${k}:\s*([\d_.]+)`).exec(m[2])
        return b ? Number(b[1].replaceAll('_', '')) : undefined
      }
      const read = { min: bound('min'), max: bound('max') }
      const declared = specs.get(m[1])?.number
      if (declared && (declared.min !== read.min || declared.max !== read.max)) {
        out.push({ file: f, line: text.slice(0, m.index).split('\n').length, rule: 'settings',
          message: `${m[1]} is declared ${range(declared)} but read with ${range(read)}` })
      }
    }
  }
}

async function checkCatalogue(out: Problem[]): Promise<void> {
  const file = join(ROOT, 'scripts', 'mods.ts')
  for (const p of validate(MODS)) out.push({ file, line: 1, rule: 'catalogue', message: p })
  for (const m of MODS) {
    let mod
    try {
      mod = await m.load()
    } catch (e) {
      out.push({ file, line: 1, rule: 'catalogue', message: `${m.id}: its module doesn't load (${(e as Error).message})` })
      continue
    }
    for (const h of m.hooks) {
      if (!h.process && typeof mod.hooks?.[h.run] !== 'function') {
        out.push({ file: join(ROOT, 'scripts', `${m.id}.ts`), line: 1, rule: 'catalogue', message: `${m.id} subscribes '${h.run}' to ${h.event} but exports no such handler` })
      }
    }
  }
}

function checkHooks(out: Problem[]): void {
  for (const [path, want] of hookFiles()) {
    let have = ''
    try {
      have = readFileSync(path, 'utf8')
    } catch {
      // missing
    }
    if (have !== want) out.push({ file: path, line: 1, rule: 'hooks', message: 'out of date with scripts/mods.ts: run node scripts/build.ts hooks' })
  }
}

function checkRepo(out: Problem[]): void {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  for (const d of Object.keys(pkg.dependencies ?? {})) out.push({ file: join(ROOT, 'package.json'), line: 1, rule: 'deps', message: `${d}: no runtime dependencies (Node built-ins only)` })
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.py')) out.push({ file: p, line: 1, rule: 'python', message: 'no Python: write it in TypeScript (CONTRIBUTING.md says when another language fits)' })
    }
  }
  walk(ROOT)
}

export async function lint(): Promise<Problem[]> {
  const out: Problem[] = []
  const { md, code } = files()
  for (const f of md) {
    if (f.endsWith('copilot-instructions.md')) continue              // it lists the words it rules out
    const lines: [number, string][] = []
    let fence = false
    readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
      if (l.trimStart().startsWith('```')) fence = !fence
      else if (!fence) lines.push([i + 1, l])
    })
    checkProse(f, lines, out, true)
  }
  for (const f of code) if (!f.endsWith('lint.ts')) checkProse(f, comments(readFileSync(f, 'utf8')), out)   // lint.ts names what it rules out
  checkFrontmatter(md, out)
  checkHeaders(code, out)
  checkSettings(code, out)
  await checkCatalogue(out)
  checkHooks(out)
  checkRepo(out)
  return out
}

export async function main(argv: string[]): Promise<number> {
  const problems = await lint()
  if (argv.includes('--json')) process.stdout.write(JSON.stringify(problems.map((p) => ({ ...p, file: relative(ROOT, p.file) })), null, 2) + '\n')
  else {
    for (const p of problems) process.stdout.write(`${relative(ROOT, p.file)}:${p.line}  ${p.rule.padEnd(9)} ${p.message}\n`)
    process.stdout.write(problems.length ? `\n${problems.length} problem${problems.length === 1 ? '' : 's'}\n` : 'lint: clean\n')
  }
  return problems.length ? 1 : 0
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
