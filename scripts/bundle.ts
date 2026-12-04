#!/usr/bin/env node
/**
 * agentarium / bundle: one self-contained file from a script and the agentarium modules it imports.
 *
 * The status line is installed as one file (~/.agentarium/statusline.mts), outside the plugin, so it
 * keeps working when the plugin moves or updates. Its source, scripts/statusline.ts, imports the
 * engine like any other script; `statusline.ts --install` and `--sync` build the installed copy with
 * this. Each local module the entry reaches, directly or through another, is inlined once, in
 * dependency order, inside a function scope of its own (so top-level names can't clash), and the
 * entry's imports of it become a destructuring of that scope's exports. Imports of Node.js built-ins
 * are kept, hoisted to the top. The code stays TypeScript: Node.js strips the types when it runs the
 * file, as it did the single file before.
 *
 * An inlined module may import local .ts files and Node.js built-ins (named, namespace or for side
 * effects), and export declarations (`export function`, `export const` ...) or a list
 * (`export { a, b as c }`). Anything else (`export default`, `export ... from`, a destructured
 * `export const`) stops the build with the file and line, so it can't produce a broken copy. Code that
 * finds its data files through `import.meta` sees the installed file's folder: look beside it too.
 *
 * Usage: bundle.ts <entry.ts> [out]   print the bundle, or write it to `out`
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** An import declaration: the whole statement, what it binds, and from where. */
type Import = { text: string, clause: string | null, from: string }

// a top-level import, one or more lines: `import x from '...'`, `import { a,\n b } from '...'`, `import '...' // why`
// (a clause has no quotes, so a match never runs on into the next import)
const IMPORT_RE = /^import\s+(?:([^'"]*?)\s+from\s+)?'([^']+)'[ \t]*;?[ \t]*(?:\/\/[^\n]*)?$/gm
const EXPORT_DECL_RE = /^export\s+(?:declare\s+)?(async\s+function\*?|function\*?|const|let|var|class|abstract\s+class|type|interface|enum|default|\{|\*)\s*([A-Za-z_$][\w$]*)?/gm

const isLocal = (from: string) => from.startsWith('.') || from.startsWith('/')
const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length

class BundleError extends Error {}

function imports(source: string): Import[] {
  return [...source.matchAll(IMPORT_RE)].map((m) => ({ text: m[0], clause: m[1]?.trim() ?? null, from: m[2] }))
}

/** `{ a, b as c, type D }` -> `{ a, b: c }`; `* as X` -> `X`; null when only types are imported. */
function binding(clause: string, file: string): string | null {
  if (/^type\s/.test(clause)) return null
  const ns = /^\*\s+as\s+([\w$]+)$/.exec(clause)
  if (ns) return ns[1]
  const named = /^\{([\s\S]*)\}$/.exec(clause)
  if (!named) throw new BundleError(`${file}: can't inline \`import ${clause}\` (a default import)`)
  const parts = named[1].split(',').map((p) => p.trim()).filter((p) => p && !/^type\s/.test(p))
    .map((p) => p.replace(/^([\w$]+)\s+as\s+([\w$]+)$/, '$1: $2'))
  return parts.length ? `{ ${parts.join(', ')} }` : null
}

/** A built-in's namespace name at the top of the bundle: node:fs -> __node_fs. */
const builtinName = (from: string) => `__${from.replace(/^node:/, 'node_').replace(/[^\w$]/g, '_')}`
/** A local module's scope name: agentarium/engine/currency.ts -> __agentarium_engine_currency. */
const moduleName = (path: string) => `__${relative(ROOT, path).replace(/\.ts$/, '').replace(/[^\w$]/g, '_')}`

/** How a module's code binds what it imports, once inlined. */
function rebind(imp: Import, from: string, file: string, builtins: Set<string>): string {
  if (!imp.clause) return ''                                 // a side effect: the module already ran, in order
  if (!isLocal(imp.from)) builtins.add(imp.from)
  const what = binding(imp.clause, file)
  if (what === null) return ''
  return `const ${what} = ${isLocal(imp.from) ? moduleName(from) : builtinName(imp.from)}`
}

/** A module's body without `export`, and the names it exports, for its scope to return. */
function unexport(source: string, file: string): { body: string, names: string[] } {
  const names: string[] = []
  let body = source.replace(EXPORT_DECL_RE, (all, kind: string, name: string | undefined, at: number) => {
    const where = `${file}:${lineOf(source, at)}`
    if (kind === 'default' || kind === '*') throw new BundleError(`${where}: can't inline \`export ${kind}\``)
    if (kind === '{') return all                             // a list: handled below
    if (!name) throw new BundleError(`${where}: can't inline a destructured export`)
    if (kind === 'let' || kind === 'var') throw new BundleError(`${where}: can't inline \`export ${kind}\` (its importers would see a copy)`)
    if (!/^(type|interface)$/.test(kind)) names.push(name)
    return all.replace(/^export\s+/, '')
  })
  body = body.replace(/^export\s+(type\s+)?\{([^}]*)\}([^\n]*)$/gm, (all, typeOnly: string | undefined, list: string, rest: string, at: number) => {
    if (/\bfrom\b/.test(rest)) throw new BundleError(`${file}:${lineOf(body, at)}: can't inline \`export ... from\``)
    if (!typeOnly) {
      for (const p of list.split(',').map((x) => x.trim()).filter((x) => x && !/^type\s/.test(x))) {
        const m = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(p)
        if (m) names.push(m[2] ? `${m[2]}: ${m[1]}` : m[1])
      }
    }
    return ''
  })
  return { body, names }
}

/** One file: the entry, with every local module it reaches inlined. Throws BundleError on what it can't inline. */
export function bundle(entry: string): string {
  const order: string[] = []
  const visiting = new Set<string>()
  const visit = (path: string, chain: string[]) => {
    if (order.includes(path)) return
    if (visiting.has(path)) throw new BundleError(`circular import: ${[...chain, path].map((p) => relative(ROOT, p)).join(' -> ')}`)
    visiting.add(path)
    for (const imp of imports(readFileSync(path, 'utf8'))) {
      // a type-only import is erased with the types: nothing to inline
      if (isLocal(imp.from) && (!imp.clause || binding(imp.clause, relative(ROOT, path)) !== null)) visit(resolve(dirname(path), imp.from), [...chain, path])
    }
    visiting.delete(path)
    order.push(path)
  }
  entry = resolve(entry)
  visit(entry, [])
  const builtins = new Set<string>()
  const scopes: string[] = []
  for (const path of order.slice(0, -1)) {
    const file = relative(ROOT, path)
    let source = readFileSync(path, 'utf8')
    const binds: string[] = []
    for (const imp of imports(source)) {
      const b = rebind(imp, resolve(dirname(path), imp.from), file, builtins)
      if (b) binds.push(b)
      source = source.replace(imp.text, () => '')
    }
    const { body, names } = unexport(source, file)
    scopes.push(`// ---- ${file}\nconst ${moduleName(path)} = (() => {\n${binds.join('\n')}\n${body.trim()}\n` +
      `return { ${names.join(', ')} }\n})()\n`)
  }
  let main = readFileSync(entry, 'utf8')
  const own = imports(main)
  if (!own.some((i) => isLocal(i.from))) return main         // nothing to inline: already one file
  const already = new Set(own.filter((i) => !isLocal(i.from)).map((i) => i.text))
  const hoisted = [...builtins].sort().map((b) => `import * as ${builtinName(b)} from '${b}'`).filter((t) => !already.has(t))
  // the modules go where the entry's first local import was: after its doc comment and built-in imports
  let inlined = [`// ---- inlined by scripts/bundle.ts`, ...hoisted, ...scopes].join('\n') + '\n'
  for (const imp of own.filter((i) => isLocal(i.from))) {
    const what = imp.clause ? binding(imp.clause, relative(ROOT, entry)) : null
    const line = what ? `const ${what} = ${moduleName(resolve(dirname(entry), imp.from))}` : ''
    main = main.replace(imp.text, () => inlined + line)       // a function: the code's own $ signs stay as they are
    inlined = ''
  }
  const header = `// Built from ${relative(ROOT, entry)} and the agentarium modules it imports, by scripts/bundle.ts: edit those, not this copy.\n`
  const shebang = main.startsWith('#!') ? main.indexOf('\n') + 1 : 0
  return main.slice(0, shebang) + header + main.slice(shebang)
}

function main(args: string[]): number {
  const [entry, out] = args
  if (!entry) {
    process.stderr.write('usage: bundle.ts <entry.ts> [out]\n')
    return 1
  }
  try {
    const text = bundle(entry)
    if (out) writeFileSync(out, text)
    else process.stdout.write(text)
    return 0
  } catch (e) {
    if (!(e instanceof BundleError)) throw e
    process.stderr.write(`bundle: ${e.message}\n`)
    return 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))   // no top-level await: statusline.ts require()s this file
