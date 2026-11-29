#!/usr/bin/env node
/**
 * agentarium / budget: daily and per-session spending limits, in your currency (GBP, USD or EUR).
 *
 * Prompt hook (Claude Code: UserPromptSubmit). Shows a notice at 80% of a limit and pauses the
 * next prompt once a limit is reached; send the same prompt again (or start it with "over-budget:")
 * to carry on. Both say where the money usually goes (engine/lessons.ts). Spend is what till
 * recorded, priced like the status line.
 * Limits are in the display currency: AGENTARIUM_CURRENCY = GBP (default) | USD | EUR.
 * Copilot bills premium requests, not tokens, so it has no spend to budget against.
 *
 * Usage (hook command):  budget.ts [source]      source = claude-code (default) | copilot
 *        budget.ts status                         print today's spend and the limits
 *
 * Env (no limit set = budget does nothing):
 *   AGENTARIUM_BUDGET_DAILY    e.g. 20     per calendar day, all sessions together
 *   AGENTARIUM_BUDGET_SESSION  e.g. 5      per session
 *   AGENTARIUM_BUDGET_MONTHLY  e.g. 500    allowance per billing period; today's limit is what's left
 *                                          of it over the working days left (see engine/allowance.ts:
 *                                          AGENTARIUM_BUDGET_RESET_DAY, _WORKDAYS, _DAYS_OFF)
 *   AGENTARIUM_BUDGET_WARN     80          percent of a limit at which to show a notice
 *   AGENTARIUM_BUDGET_MODE     block (default) | warn (notices only) | off
 *   AGENTARIUM_BUDGET_PROFILE  e.g. frugal: once today's budget passes its warning share, switch to this
 *                              profile for the rest of the day, from the next prompt (opt-in; see profile.ts)
 * Always exits 0 on hook runs; a crash never blocks a prompt (errors go to <db>.err).
 */
import { loadSettings } from '../agentarium/config.ts'
import type { HookHandler } from '../agentarium/core/index.ts'
import * as budget from '../agentarium/engine/budget.ts'
import * as currency from '../agentarium/engine/currency.ts'
import * as lessons from '../agentarium/engine/lessons.ts'
import * as store from '../agentarium/engine/store.ts'
import { isMain } from '../agentarium/util.ts'
import { hook } from './mods.ts'

function status(): void {
  const lim = budget.loadLimits()
  const [code, symbol, rate] = currency.current()
  const db = store.connect(loadSettings().dbPath)
  let spent: number
  let day: budget.DailyCap | null
  try {
    spent = store.dayCostUsd(db) * rate
    day = budget.dailyCap(db, lim, rate, symbol)
  } finally {
    db.close()
  }
  const show = (v: number | null) => (v !== null ? currency.formatMoney(v, symbol) : 'not set')
  process.stdout.write(`Spent today: ${currency.formatMoney(spent, symbol)} (${code})\n` +
    `Daily limit: ${show(day ? day.cap : null)}${day?.note ? ` (${day.note})` : ''}\n` +
    (lim.monthly ? `Monthly allowance: ${show(lim.monthly)}, resets on day ${lim.calendar.resetDay}\n` : '') +
    `Session limit: ${show(lim.session)}\nMode: ${lim.mode}\n`)
}

/** Prompt: a limit reached pauses the prompt; past the warning share, a notice. */
const prompt: HookHandler = (input, ctx) => {
  const limits = budget.loadLimits()
  if (!budget.active(limits)) return
  const db = store.connect(ctx.dbPath)
  let d: budget.Decision | null
  try {
    d = budget.check(db, input.sessionId, input.prompt, limits)
    budget.markPhase(db, limits)
  } finally {
    db.close()
  }
  if (!d) return
  const message = d.message + lessons.teach(ctx.dbPath, 'over-budget', { sessionId: input.sessionId, source: ctx.adapter.name })
  return { action: d.action === 'blocked' ? 'block' : 'warn', message }
}

export const hooks = { prompt }

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const arg = argv[0] ?? 'claude-code'
  if (arg === 'status') {
    status()
    return 0
  }
  return hook('budget', 'prompt', arg, { hooks })
}

if (isMain(import.meta.url)) process.exitCode = await main()
