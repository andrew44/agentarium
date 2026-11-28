/**
 * One logger for every hook, mod and helper. A hook's stdout is read by the platform (Claude Code
 * injects a prompt hook's stdout into the model's context), so nothing here ever writes to stdout.
 *
 *   error, warn   always kept, in <db>.err beside the database (what `agentarium doctor` reads)
 *   info, debug   only with AGENTARIUM_DEBUG=1, to stderr, which the platforms keep out of the
 *                 conversation (Claude Code shows it with --debug or in verbose mode)
 *
 * Every line is prefixed with its scope (`diet guard`, `controller tool_call`), so one file serves all.
 */
import { defaultDbPath } from '../config.ts'
import { errText, logErr } from '../util.ts'
import type { Logger, LogLevel } from './types.ts'

export const debugOn = () => ['1', 'on', 'true'].includes((process.env.AGENTARIUM_DEBUG ?? '').trim().toLowerCase())

function toStderr(level: LogLevel, scope: string, msg: string): void {
  try {
    process.stderr.write(`agentarium ${level} [${scope}] ${msg}\n`)
  } catch {
    // stderr closed: nothing else to do
  }
}

/** A logger for `scope`. `dbPath` decides where errors go (default: the database in use). */
export function logger(scope: string, dbPath: string = defaultDbPath()): Logger {
  return {
    debug: (msg) => debugOn() && toStderr('debug', scope, msg),
    info: (msg) => debugOn() && toStderr('info', scope, msg),
    warn: (msg) => {
      logErr(dbPath, `${scope}: ${msg}`)
      if (debugOn()) toStderr('warn', scope, msg)
    },
    error: (msg, err) => {
      logErr(dbPath, err === undefined ? `${scope}: ${msg}` : `${scope}: ${msg}\n${errText(err)}`)
      if (debugOn()) toStderr('error', scope, err === undefined ? msg : `${msg}: ${errText(err).split('\n')[0]}`)
    },
  }
}
