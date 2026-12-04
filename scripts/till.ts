#!/usr/bin/env node
/**
 * agentarium / till: tag each AI coding session OPEX (run) or CAPEX (build), logged by session id.
 *
 * Thin hook runner. The logic lives in the shared engine (agentarium/engine); the platform
 * named by [source] picks its adapter (agentarium/adapters). Same engine for every platform.
 *
 * Usage (hook command):
 *   till.ts prompt   [source]   # every user prompt   (Claude: UserPromptSubmit, Copilot: userPromptSubmitted)
 *   till.ts tool     [source]   # every tool call     (Copilot: postToolUse; Claude reads its transcript instead)
 *   till.ts finalize [source]   # turn / session end  (Claude: Stop, SessionEnd; Copilot: sessionEnd)
 *   till.ts capabilities        # print what each platform adapter supports (JSON)
 *
 * [source] is claude-code (default) or copilot. Reads the hook JSON on stdin, prints NOTHING
 * on hook runs (UserPromptSubmit stdout is injected into the model context), and always exits 0
 * so it can never block a session. Errors go to <db>.err. Node.js 22.18+, built-ins only.
 *
 * Every run also hands the hook's lifecycle event to the TelemetryEngine (agentarium/services/telemetry.ts),
 * which stores it in the shared event format (AGENTARIUM_TELEMETRY=off to stop).
 *
 * Settings (env): AGENTARIUM_DB, AGENTARIUM_STORE_PROMPT, AGENTARIUM_SKILL_MAP,
 * AGENTARIUM_LLM, AGENTARIUM_LLM_URL, AGENTARIUM_LLM_KEY, AGENTARIUM_LLM_MODEL, AGENTARIUM_LLM_TIMEOUT.
 * See docs/configuration.md.
 */
import { loadSettings } from '../agentarium/config.ts'
import type { HookHandler } from '../agentarium/core/index.ts'
import * as session from '../agentarium/engine/session.ts'
import * as store from '../agentarium/engine/store.ts'
import { report } from '../agentarium/platform/registry.ts'
// telemetry alone, not all five services: till runs first, so every prompt waits for what it loads
import * as TelemetryEngine from '../agentarium/services/telemetry.ts'
import { isMain } from '../agentarium/util.ts'
import { hook } from './mods.ts'

/** The three recording modes. Every run also hands the event to the TelemetryEngine. One connection does both,
 *  and a prompt or a tool call is one commit: each commit waits for the disk several times, on every prompt. */
const recorder = (mode: 'prompt' | 'tool' | 'finalize'): HookHandler => async (input, ctx) => {
  const settings = loadSettings()
  const db = store.connect(settings.dbPath)
  try {
    if (mode === 'finalize') {
      await session.finalize(ctx.adapter, input.payload, settings, db)        // not one transaction: it may call an LLM
      TelemetryEngine.ingest(ctx.adapter, input.payload, mode, settings.dbPath, db)
    } else {
      db.transaction(() => {
        if (mode === 'tool') session.recordTool(ctx.adapter, input.payload, settings, db)
        else session.recordPrompt(ctx.adapter, input.payload, settings, db)
        TelemetryEngine.ingest(ctx.adapter, input.payload, mode, settings.dbPath, db)   // the shared event, for every platform
      })
    }
  } finally {
    db.close()
  }
}

export const hooks = { prompt: recorder('prompt'), tool: recorder('tool'), finalize: recorder('finalize') }

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const mode = argv[0] ?? 'prompt'
  const source = argv[1] ?? 'claude-code'
  if (mode === 'capabilities') {
    process.stdout.write(JSON.stringify(report(), null, 2) + '\n')
    return 0
  }
  return hook('till', mode === 'finalize' || mode === 'tool' ? mode : 'prompt', source, { hooks })
}

if (isMain(import.meta.url)) process.exitCode = await main()
