/**
 * Where Claude Code keeps its transcripts (~/.claude/projects/<folder>/<session>.jsonl), and finding one.
 * Shared by every helper that replays a session; reading what is in a transcript is trace.ts's job.
 */
import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** ~/.claude/projects: one folder per working folder, one .jsonl per session. */
export const projectsDir = () => join(homedir(), '.claude', 'projects')

function mtime(p: string): number {
  try {
    return statSync(p).mtimeMs
  } catch {
    return 0
  }
}

/** True when a hook's transcript_path is a file there to read. Claude Code writes the transcript in the
 *  background, so a new session's first hooks can name one that doesn't exist yet: that is no error. */
export function onDisk(path: string | null | undefined): path is string {
  try {
    return Boolean(path) && statSync(path!).isFile()
  } catch {
    return false
  }
}

function jsonl(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => join(dir, f))
  } catch {
    return []
  }
}

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(dir, d.name))
  } catch {
    return []
  }
}

/** The transcript to look at: the one named, else the session's, else the newest for this folder (or
 *  anywhere, when this folder has none). Null when there is none. */
export function findTranscript(a: { transcript?: string | null, session?: string | null }): string | null {
  if (a.transcript) return a.transcript
  const base = projectsDir()
  if (a.session) {
    for (const d of subdirs(base)) {
      const p = join(d, `${a.session}.jsonl`)
      if (mtime(p)) return p
    }
    return null
  }
  const munged = process.cwd().replace(/[^A-Za-z0-9]/g, '-')
  let files = jsonl(join(base, munged))
  if (!files.length) files = subdirs(base).flatMap(jsonl)
  return files.length ? files.reduce((a, b) => (mtime(b) > mtime(a) ? b : a)) : null
}

/** Transcripts (one per session) changed in the last `days` days (0 = all), newest first. Subagent
 *  transcripts in a session's own folder are skipped. */
export function recentTranscripts(days: number, root = projectsDir(), limit = 500): string[] {
  const since = days > 0 ? Date.now() - days * 86_400_000 : 0
  const found: [string, number][] = []
  const scan = (dir: string, depth: number) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory() && depth < 1) scan(p, depth + 1)
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        const m = mtime(p)
        if (m && m >= since) found.push([p, m])
      }
    }
  }
  scan(root, 0)
  return found.sort((a, b) => b[1] - a[1]).slice(0, limit).map(([p]) => p)
}
