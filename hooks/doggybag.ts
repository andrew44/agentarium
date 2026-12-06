// doggybag in the prompt box. scripts/doggybag.ts packs a "where we got to" note just before the prompt
// cache goes cold (or when you run `agentarium doggybag`), while nobody is looking. Once one is packed,
// this offers the next prompt that uses it as the prompt box's dim suggestion, Tab to take: `/clear`,
// which starts a fresh session with the note loaded instead of re-writing the whole cold conversation.
// The note's metadata says what to offer (`suggest`, null for nothing), so doggybag.ts decides and this
// only watches: one file stat every 5 seconds, and one doggybag.ts run per session to learn where that
// file is (at the start, and again after /clear, which starts a new session without session.start).
// Only a note packed since the last turn ended is offered, once: a cold prompt packs one as its turn
// starts, and by the time the box is free again the cache is warm. Nothing in a session with no prompt
// box (claude -p). Off with AGENTARIUM_DOGGYBAG_SUGGEST=off or AGENTARIUM_DOGGYBAG=off.
// band.tsx, the plugin's one hooks module, calls startDoggybag at session.start and turnEnded at turn.complete.
import type { EngineInterface } from 'claude-code'

import { runScript } from './run'

const CHECK_MS = 5000

let watched: { sid: string, meta: string | null, mtime: number } | null = null
let since = 0          // ms: a note written before this is out of date (packed before a turn ended, or before we looked)
let busy = false

/** Where this session's note metadata goes, from doggybag.ts itself (it knows AGENTARIUM_DOGGYBAG_DIR). */
async function where($: EngineInterface, sid: string) {
  const { exitCode, stdout } = await runScript($, ['doggybag.ts', 'where'], JSON.stringify({ session_id: sid, cwd: await $.session.cwd() }))
  if (exitCode !== 0 || !stdout.trim()) return null        // AGENTARIUM_DOGGYBAG=off prints nothing
  const meta = (JSON.parse(stdout) as { meta?: unknown }).meta
  return typeof meta === 'string' && meta ? meta : null
}

/** Offer a newly packed note's next prompt in the prompt box. */
export async function checkDoggybag($: EngineInterface) {
  if (busy) return
  busy = true
  try {
    if (!(await $.session.surfaces()).length) return       // no prompt box (yet): claude -p, or an app still attaching
    const sid = await $.session.id()
    if (watched?.sid !== sid) {
      since = await $.clock.now()
      watched = { sid, meta: null, mtime: 0 }               // set first: a script that won't run isn't retried every 5s
      watched.meta = await where($, sid)
      return
    }
    if (!watched.meta) return
    const { mtimeMs } = await $.fs.stat(watched.meta).catch(() => ({ mtimeMs: 0 }))   // nothing packed yet
    if (!mtimeMs || mtimeMs === watched.mtime) return
    watched.mtime = mtimeMs
    const note = JSON.parse(await $.fs.read(watched.meta)) as { suggest?: unknown, written?: unknown }
    if (typeof note.suggest !== 'string' || !note.suggest || !(Number(note.written) * 1000 > since)) return
    // shown only while the box is empty and no turn runs; either way this note has had its turn
    await $.prompt.suggest({ text: note.suggest })
  } catch (err) {
    $.ui.log(`agentarium doggybag: ${String(err)}`, { to: 'debug' })
  } finally {
    busy = false
  }
}

/** At session.start: look for a new note every 5 seconds. */
export function startDoggybag($: EngineInterface) {
  watched = null
  since = 0
  busy = false
  $.clock.every(CHECK_MS, () => checkDoggybag($))     // stops on a reload; the new module starts its own
}

/** At turn.complete: a note packed before now is out of date (the turn re-wrote the cache). */
export async function turnEnded($: EngineInterface) {
  since = Math.max(since, await $.clock.now().catch(() => 0))
}
