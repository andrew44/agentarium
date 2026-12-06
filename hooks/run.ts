// How the mod runs agentarium's scripts: `scripts/run.sh <script> <args>`, the way the hook files do.
// The band (hooks/band.tsx) runs statusline.ts --json with it, and doggybag's prompt suggestion
// (hooks/doggybag.ts) asks doggybag.ts where this session's notes go. Not a hooks module itself.
import type { EngineInterface } from 'claude-code'

// $.process.run starts argv[0] itself (no shell), on the app's own PATH: on Windows that has no
// `sh` (hooks.json's commands get Git Bash from Claude Code; this doesn't), so try these in turn.
// Windows tries Git Bash before the PATH: `bash` there is often C:\Windows\System32\bash.exe, WSL's,
// which can't see a C:\ path and answers 127.
const SHELLS = ['sh', 'bash']
const GIT_BASHES = ['C:/Program Files/Git/bin/bash.exe', 'C:/Program Files (x86)/Git/bin/bash.exe']
const NOT_RUN = [126, 127]       // the shell started but couldn't find or run run.sh: try the next

let shell: string | null = null   // the first of SHELLS that started

/** Forget the shell that worked, for a fresh start (band.tsx's register). */
export function resetShell() {
  shell = null
}

/** The shells to try on Windows: the Git Bash Claude Code is told to use, the usual installs, then
 *  the PATH. */
async function windowsShells($: EngineInterface) {
  const [configured, local] = await Promise.all([
    $.env.get('CLAUDE_CODE_GIT_BASH_PATH').catch(() => undefined),
    $.env.get('LOCALAPPDATA').catch(() => undefined),
  ])
  const found = [configured, ...GIT_BASHES, local && `${local}/Programs/Git/bin/bash.exe`, ...SHELLS]
    .filter((s): s is string => !!s)
    .map(s => s.replaceAll('\\', '/'))
  return [...new Set(found)]
}

/** Runs `run.sh args`, through the first shell that starts and finds it. */
export async function runScript($: EngineInterface, args: string[], stdin: string) {
  const { platform } = await $.session.info()
  const windows = platform === 'windows'
  const shells = shell ? [shell] : windows ? await windowsShells($) : SHELLS
  // C:\Users\... reaches a shell as C:Users...: forward slashes work in Git Bash and sh alike
  const script = `${windows ? $.plugin.root.replaceAll('\\', '/') : $.plugin.root}/scripts/run.sh`
  let lastError: unknown
  for (const [i, sh] of shells.entries()) {
    try {
      const result = await $.process.run([sh, script, ...args], {
        stdin, env: await $.process.hookEnv(), timeoutMs: 10000 })
      if (NOT_RUN.includes(result.exitCode) && i < shells.length - 1) {
        lastError = `${sh} exited ${result.exitCode}: ${result.stderr.trim()}`
        continue
      }
      if (!NOT_RUN.includes(result.exitCode)) shell = sh
      return result
    } catch (err) {
      lastError = err                             // couldn't start (or timed out): try the next
    }
  }
  throw new Error(`no shell could run scripts/run.sh (tried ${shells.join(', ')}): ${String(lastError)}`)
}
