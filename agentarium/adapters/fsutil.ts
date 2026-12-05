/** Small filesystem helpers the adapters share (no platform logic here). */
import { readdirSync, statSync, type Dirent } from 'node:fs'
import { join } from 'node:path'

export function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

const SKIP = new Set(['.git', 'node_modules'])

/** `dir` and every folder under it, at most `depth` levels down and never inside .git or node_modules, each with
 *  its entries. An entry says what it is, so nothing is stat'ed on the way. */
export function* folders(dir: string, depth: number): Generator<[string, Dirent[]]> {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  yield [dir, entries]
  if (depth <= 0) return
  for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name)) yield* folders(join(dir, e.name), depth - 1)
}
