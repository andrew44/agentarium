#!/usr/bin/env node
/**
 * agentarium / haggle: agree a price before the work starts. Every substantial task gets a quote
 * (input, output and tool costs, from your own history) and a contract: a target and a maximum.
 * No more finding out afterwards that a simple change cost £5.
 *
 * Hooks (Claude Code):
 *   UserPromptSubmit  haggle.ts prompt   quote a substantial prompt and open a contract (the first few
 *                                        quotes also say how to scope a task so it costs less)
 *   PreToolUse        haggle.ts guard    track spend as the task runs; tell you when it passes the
 *                                        estimate; at the cap, stop the agent and ask for approval
 *   Stop              haggle.ts settle   bring the contract's spend up to date
 *   SessionEnd        haggle.ts close    close it (its accuracy calibrates later estimates)
 *
 * In a prompt:
 *   haggle £2: <task>       agree a price yourself: £2 is a hard cap the agent must ask to exceed
 *   haggle +£1  /  approve  approve more spend for the current task (approve alone: half the cap again)
 *   haggle off              drop the current contract
 *
 * Commands:
 *   haggle.ts quote "task" [--price 2] [--context TOKENS] [--model M]   is this task worth £2?
 *   haggle.ts status [--json]                                           recent contracts: quoted vs actual
 *
 * Env:
 *   AGENTARIUM_HAGGLE         quote (default: quotes, warns, enforces only prices you set) | strict
 *                             (enforce every quote's cap) | off
 *   AGENTARIUM_HAGGLE_MIN     smallest estimate worth a contract, in your currency (default 0.50)
 *   AGENTARIUM_HAGGLE_CAP_X   cap = this x the estimate (default 2)
 * Hooks always exit 0; a crash never blocks anything (errors go to <db>.err).
 */
import type { Decision, HookHandler } from '../agentarium/core/index.ts'
import { defaultDbPath } from '../agentarium/config.ts'
import * as contract from '../agentarium/engine/contract.ts'
import * as currency from '../agentarium/engine/currency.ts'
import * as lessons from '../agentarium/engine/lessons.ts'
import { withDb, type Db, type Row } from '../agentarium/engine/db.ts'
import * as store from '../agentarium/engine/store.ts'
import * as trace from '../agentarium/engine/trace.ts'
import { premiumBilled } from '../agentarium/platform/registry.ts'
import { threshold } from '../agentarium/services/policy.ts'
import { argValue, isMain, readStdin, type Obj } from '../agentarium/util.ts'
import { hook } from './mods.ts'

const PRICE_RE = /^\s*(?:haggle|cap|budget)\s*([£$€])?\s*(\d+(?:\.\d+)?)\s*([£$€])?\s*:/i
const RAISE_RE = /^\s*(?:haggle\s*\+|(?:haggle\s+)?approve\b)\s*([£$€])?\s*(\d+(?:\.\d+)?)?/i
const OFF_RE = /^\s*haggle\s*:?\s*(off|cancel|stop)\b/i
const FOLLOW_UP_RE = /^\s*(yes|yeah|yep|no|nope|ok(ay)?|sure|thanks|thank you|continue|go( ahead| on)?|do it|carry on|sounds good|lgtm)\b/i
const TAIL = 512 * 1024
const BIG = ['COMPLEX', 'REASONING']

const mode = () => (process.env.AGENTARIUM_HAGGLE ?? 'quote').trim().toLowerCase()

// the bounds declared in scripts/mods.ts: 0 is a real minimum (quote every substantial task)
const minPrice = () => threshold('AGENTARIUM_HAGGLE_MIN', 0.5, { min: 0 })
const capTimes = () => threshold('AGENTARIUM_HAGGLE_CAP_X', 2, { min: 1 })

type Ctx = { ctx: number, model: string, offset: number }

/** Context size and model right now, and where the transcript ends (spend is counted from there). */
function where(path: string | null): Ctx {
  if (!path) return { ctx: 0, model: 'claude-sonnet-5-5', offset: 0 }
  try {
    const t = trace.parse(path, { tail: TAIL })
    const last = t.turns[t.turns.length - 1]
    return { ctx: last?.ctx ?? 0, model: trace.lastModel(t) ?? 'claude-sonnet-5-5', offset: t.bytes }
  } catch {
    return { ctx: 0, model: 'claude-sonnet-5-5', offset: 0 }
  }
}

/** The scorer sommelier routes with: haggle prices a task by its complexity tier. */
export type Scorer = (prompt: string, contextTokens?: number) => { tier: string }

export function quote(db: Db, prompt: string, c: Ctx, score: Scorer): contract.Estimate {
  const tier = score(prompt, c.ctx).tier
  return contract.estimate(tier, c.ctx, c.model, contract.history(db))
}

/** Prompt: quote a substantial task and agree its cap; 'haggle £X: ...' sets the price, 'haggle +£X' raises it. */
const prompt: HookHandler = async (input, ctx) => {
  if (ctx.setting('AGENTARIUM_HAGGLE') === 'off' || premiumBilled(input.platform)) return
  const sid = input.sessionId
  const text = input.prompt
  if (!text.trim()) return
  const path = input.transcript
  const [, symbol, rate] = currency.current()
  const money = (usd: number) => currency.formatMoney(usd * rate, symbol)
  const warn = (message: string): Decision => ({ action: 'warn', message })
  const note = (message: string): Decision => ({ action: 'context', message })
  const db = store.connect(ctx.dbPath)
  try {
    if (OFF_RE.test(text)) {
      const c = contract.close(db, sid, 'cancelled')
      return warn(c ? `haggle: contract dropped (it had cost ${money(Number(c.spent_usd) || 0)}).` : 'haggle: no contract to drop.')
    }
    const raise = RAISE_RE.exec(text)
    const live = contract.open(db, sid)
    if (raise && live && !PRICE_RE.test(text) && (/^\s*haggle/i.test(text) || live.status === 'capped')) {
      const spent = contract.progress(db, live)
      const extra = raise[2] ? Number(raise[2]) / rate : Math.max(Number(live.cap_usd), spent) * 0.5
      const cap = Math.max(Number(live.cap_usd), spent) + extra
      db.run("UPDATE contracts SET cap_usd=?, status='open', warned=1 WHERE id=?", cap, live.id)
      return [warn(`haggle: approved. New cap ${money(cap)} (${money(spent)} spent so far).`),
        note(`The user approved more spend for this task: the cap is now ${money(cap)}. Carry on.`)]
    }
    const price = PRICE_RE.exec(text)
    const words = text.split(/\s+/).filter(Boolean).length
    if (!price && (words < 6 || FOLLOW_UP_RE.test(text))) return       // a follow-up: same task, same contract
    const c = where(path)
    const { score } = await ctx.use<{ score: Scorer }>('sommelier')
    const e = quote(db, text.replace(PRICE_RE, ''), c, score)
    const minUsd = minPrice() / rate
    if (!price && !BIG.includes(e.tier) && e.mid < minUsd) return
    const explicit = Boolean(price)
    const cap = explicit ? Number(price![2]) / rate : e.mid * capTimes()
    const target = Math.min(e.mid, cap)
    contract.start(db, sid, e, target, cap, explicit, path, c.offset)
    const b = e.breakdown
    const range = `${money(e.low)}–${money(e.high)}`
    const hard = explicit || mode() === 'strict'
    let msg = `haggle: ${e.tier.toLowerCase()} task, quoted ${money(e.mid)} (likely ${range}: input ${money(b.input)}, ` +
      `tools ${money(b.tools)}, output ${money(b.output)}). ${hard ? 'Agreed cap' : 'Cap'} ${money(cap)}.`
    if (explicit && e.mid > cap) msg += ` Your price is under the estimate, so expect to be asked to approve more.`
    if (!explicit) msg += ` Set your own price with 'haggle ${symbol}X: ...'.` + lessons.teach(ctx.dbPath, 'big-task', { sessionId: sid, source: ctx.adapter.name })
    return [warn(msg), note(
      `Task contract (agentarium haggle): this task is estimated at ${money(e.mid)} (range ${range}); ` +
      `${hard ? 'the user has agreed a hard cap of' : 'the cap is'} ${money(cap)}. Work economically: read only what you need, ` +
      'avoid repeating calls, keep tool output small. If it looks like the task will cost more than the cap, stop, report ' +
      'what is done and what is left, and ask the user to approve more.')]
  } finally {
    db.close()
  }
}

/** Pre-tool: once a task reaches its cap, a hard cap refuses the next call; a soft one says so once. */
const guard: HookHandler = (input, ctx) => {
  if (ctx.setting('AGENTARIUM_HAGGLE') === 'off' || premiumBilled(input.platform)) return
  return withDb(ctx.dbPath, (db) => {
    if (!db.tables().has('contracts')) return null
    const c = contract.open(db, input.sessionId)
    return c ? decide(db, c, contract.progress(db, c)) : null
  })
}

/** Turn end: bring the contract's spend up to date. Session end: close it. */
const settleOr = (close: boolean): HookHandler => (input, ctx) => {
  if (ctx.setting('AGENTARIUM_HAGGLE') === 'off' || premiumBilled(input.platform)) return
  withDb(ctx.dbPath, (db) => {
    if (!db.tables().has('contracts')) return
    if (close) contract.close(db, input.sessionId)
    else {
      const c = contract.open(db, input.sessionId)
      if (c) contract.progress(db, c)
    }
  })
}

export const hooks = { prompt, guard, settle: settleOr(false), close: settleOr(true) }

/** What haggle offers other mods. */
export const api = { quote }

/** What a contract's spend means for the next tool call: refuse it at a hard cap, else say once that it passed. */
export function decide(db: Db, c: Row, spent: number): Decision | null {
  const [, symbol, rate] = currency.current()
  const money = (usd: number) => currency.formatMoney(usd * rate, symbol)
  const cap = Number(c.cap_usd)
  const target = Number(c.target_usd)
  const warned = Number(c.warned) || 0
  const hard = Boolean(c.explicit) || mode() === 'strict'
  if (spent >= cap) {
    if (hard) {
      db.run("UPDATE contracts SET status='capped' WHERE id=?", c.id)
      return { action: 'deny', message: `haggle: the agreed cap of ${money(cap)} for this task has been reached (${money(spent)} spent). ` +
        'Stop now and make no more tool calls. Tell the user what is done, what is left and roughly what finishing would cost, ' +
        `and ask them to approve more spend (they reply 'haggle +${symbol}X' or 'approve').` }
    }
    if (warned & 2) return null
    db.run('UPDATE contracts SET warned=? WHERE id=?', warned | 2, c.id)
    return { action: 'warn', message: `haggle: this task has cost ${money(spent)}, past its ${money(cap)} cap. ` +
      `Interrupt it if it isn't worth more (use 'haggle ${symbol}X: ...' next time to have the agent stop and ask).` }
  }
  if (spent >= target && !(warned & 1)) {
    db.run('UPDATE contracts SET warned=? WHERE id=?', warned | 1, c.id)
    return { action: 'warn', message: `haggle: this task has cost ${money(spent)}, past its ${money(target)} estimate (cap ${money(cap)}).` }
  }
  return null
}

function status(args: string[]): number {
  const [code, symbol, rate] = currency.current()
  const rows = withDb(defaultDbPath(), (db) => {
    contract.ensure(db)
    return db.all('SELECT * FROM contracts ORDER BY id DESC LIMIT 20')
  })
  if (args.includes('--json')) {
    process.stdout.write(JSON.stringify({ currency: code, contracts: rows.map((r) => ({ ...r, transcript: undefined })) }, null, 2) + '\n')
    return 0
  }
  if (!rows.length) {
    process.stdout.write('haggle: no contracts yet. Substantial prompts get one automatically.\n')
    return 0
  }
  const m = (usd: number) => currency.formatMoney(usd * rate, symbol)
  process.stdout.write('| When | Tier | Quoted | Cap | Spent | Status |\n|---|---|---:|---:|---:|---|\n' + rows.map((r) =>
    `| ${String(r.ts).slice(0, 16).replace('T', ' ')} | ${r.tier} | ${m(r.est_mid)} | ${m(r.cap_usd)}${r.explicit ? ' (agreed)' : ''} | ` +
    `${m(r.spent_usd || 0)} | ${r.status} |`).join('\n') + '\n')
  return 0
}

async function quoteCmd(args: string[]): Promise<number> {
  const text = args.filter((a, i) => !a.startsWith('--') && !['--price', '--context', '--model'].includes(args[i - 1])).join(' ') || readStdin()
  if (!text.trim()) {
    process.stderr.write('Usage: haggle.ts quote "describe the task" [--price 2] [--context TOKENS] [--model M]\n')
    return 2
  }
  const [code, symbol, rate] = currency.current()
  const m = (usd: number) => currency.formatMoney(usd * rate, symbol)
  const c: Ctx = { ctx: Number(argValue(args, '--context') ?? 0) || 0, model: argValue(args, '--model') ?? 'claude-sonnet-5-5', offset: 0 }
  const { score } = await import('./sommelier.ts')
  const e = withDb(defaultDbPath(), (db) => quote(db, text, c, score))
  const price = Number(argValue(args, '--price')?.replace(/^[£$€]/, '') ?? NaN)
  const out: Obj = { currency: code, ...e, low: e.low * rate, mid: e.mid * rate, high: e.high * rate, model: c.model,
    breakdown: Object.fromEntries(Object.entries(e.breakdown).map(([k, v]) => [k, v * rate])) }
  let verdict = ''
  if (Number.isFinite(price)) {
    out.price = price
    verdict = price >= e.high * rate ? `Yes: ${m(price / rate)} covers even a long run (up to ${m(e.high)}).`
      : price >= e.mid * rate ? `Probably: ${m(price / rate)} covers the likely cost (${m(e.mid)}), but a long run could reach ${m(e.high)}.`
        : price >= e.low * rate ? `Tight: ${m(price / rate)} only covers it if it goes well; expect about ${m(e.mid)}.`
          : `Unlikely: expect at least ${m(e.low)}, most likely ${m(e.mid)}.`
    out.verdict = verdict
  }
  if (args.includes('--json')) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n')
    return 0
  }
  const b = e.breakdown
  process.stdout.write(`Quote (${e.tier.toLowerCase()} task, ~${e.turns} turns on ${c.model}): ${m(e.mid)}, likely ${m(e.low)}–${m(e.high)}.\n` +
    `  input ${m(b.input)} · tools ${m(b.tools)} · output ${m(b.output)}` +
    `${e.samples ? ` · from ${e.samples} of your sessions` : ' · no history yet, using defaults'}` +
    `${e.calibration !== 1 ? ` · calibrated x${e.calibration.toFixed(2)}` : ''}\n` + (verdict ? verdict + '\n' : ''))
  return 0
}

export async function main(argv: string[]): Promise<number> {
  const [cmd = '', ...args] = argv
  if (['prompt', 'guard', 'settle', 'close'].includes(cmd)) return hook('haggle', cmd, args[0] ?? 'claude-code', { hooks, api })
  if (cmd === 'quote') return quoteCmd(args)
  if (cmd === 'status') return status(args)
  process.stderr.write('Commands: quote, status (hooks: prompt, guard, settle, close)\n')
  return 2
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
