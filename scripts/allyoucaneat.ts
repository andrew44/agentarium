#!/usr/bin/env node
/**
 * agentarium / all-you-can-eat: are you on the right plan?
 *
 * The same Claude Code work can be paid for per token (an API key) or by subscription (Pro, Max).
 * till prices every session at API rates whichever you use, so your ledger already holds the
 * pay-as-you-go price of your actual work. all-you-can-eat sets that against each plan:
 *
 *   on pay-as-you-go   which subscriptions cost less than your typical month (candidates, since every
 *                      subscription has usage limits that reset every few hours and weekly)
 *   on a subscription  how many times over it paid for itself, or, if you used less than you pay for,
 *                      what pay-as-you-go or a lower plan would have cost
 *   on Enterprise      (usage billed at API prices under a spend limit the admin sets) the monthly
 *                      spend cap to ask for
 *
 * with your heaviest 5-hour stretch and week, the shape that runs into usage limits. On pay-as-you-go
 * and Enterprise it also suggests a monthly spend cap, in your currency: your busiest month (this one,
 * if it is on course for more) plus --headroom per cent (default 25), up to a round figure. It covers
 * a heavy month and still stops a runaway one.
 *
 *   allyoucaneat.ts [--plan api|pro|max5|max20|enterprise] [--months 3] [--headroom 25] [--json] [--currency USD]
 *
 * Plans and prices: data/plans.json, overridden or added to by id in ~/.agentarium/plans.json.
 * Your plan: --plan, or AGENTARIUM_PLAN. Claude Code only (Copilot bills premium requests). Read-only.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { defaultDbPath } from '../agentarium/config.ts'
import { formatMoney } from '../agentarium/engine/currency.ts'
import { withDb } from '../agentarium/engine/db.ts'
import { CostEngine } from '../agentarium/services/index.ts'
import { argValue, isMain, isObj, parseTs, today, type Obj } from '../agentarium/util.ts'
import { numArg, round2, useCurrency, write } from './common.ts'

export const PLANS_FILE = join(import.meta.dirname, '..', 'data', 'plans.json')
const userFile = () => join(process.env.AGENTARIUM_HOME || join(homedir(), '.agentarium'), 'plans.json')
const MIN_DAYS_TO_PROJECT = 7

/** metered: pay per token. subscription: a flat price with usage limits. enterprise: usage at API prices under a
 *  monthly spend limit the organisation sets, plus a seat price (usd_per_month, 0 when you haven't set yours). */
export type Plan = { id: string, name: string, kind: 'metered' | 'subscription' | 'enterprise', usd_per_month: number }
const KINDS = ['metered', 'subscription', 'enterprise'] as const

function readJson(p: string): Obj {
  try {
    const d = JSON.parse(readFileSync(p, 'utf8'))
    return isObj(d) ? d : {}
  } catch {
    return {}
  }
}

/** Shipped plans, then ~/.agentarium/plans.json (same id replaces, `"disabled": true` removes). */
export function plans(extra?: Obj): Plan[] {
  const rows = new Map<string, Obj>()
  for (const src of [readJson(PLANS_FILE), extra ?? readJson(userFile())]) {
    for (const r of Array.isArray(src.plans) ? src.plans : []) {
      if (isObj(r) && r.id) rows.set(String(r.id), { ...(rows.get(String(r.id)) ?? {}), ...r })
    }
  }
  return [...rows.values()].filter((r) => !r.disabled && Number.isFinite(Number(r.usd_per_month)))
    .map((r) => ({ id: String(r.id), name: String(r.name ?? r.id), kind: KINDS.find((k) => k === r.kind) ?? 'subscription',
      usd_per_month: Number(r.usd_per_month) }))
    .sort((a, b) => a.usd_per_month - b.usd_per_month)
}

const monthOf = (day: string) => day.slice(0, 7)
const daysIn = (month: string) => {
  const [y, m] = month.split('-').map(Number)
  return new Date(y, m, 0).getDate()
}
function shiftMonth(month: string, k: number): string {
  const [y, m] = month.split('-').map(Number)
  const d = new Date(y, m - 1 + k, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

/** Up to a figure worth typing into a limit: two significant figures, whole units at least (245 -> 250,
 *  1,234 -> 1,300, 3.2 -> 4). */
export function roundUp(x: number): number {
  if (!(x > 0)) return 0
  const step = Math.max(1, 10 ** (Math.floor(Math.log10(x)) - 1))
  return Math.ceil(x / step - 1e-9) * step
}

/** Largest spend inside any window of `seconds` (two pointers over time-ordered events). */
export function peakWindow(events: { t: number, usd: number }[], seconds: number): number {
  let best = 0
  let sum = 0
  let lo = 0
  for (let hi = 0; hi < events.length; hi++) {
    sum += events[hi].usd
    while (events[hi].t - events[lo].t >= seconds) sum -= events[lo++].usd
    best = Math.max(best, sum)
  }
  return best
}

export function build(args: string[], dbPath = defaultDbPath(), day = today()): Obj {
  const months = Math.max(1, Math.min(24, Math.trunc(numArg(args, '--months', 3))))
  const list = plans()
  const planArg = (argValue(args, '--plan') ?? process.env.AGENTARIUM_PLAN ?? '').trim().toLowerCase()
  const current = list.find((p) => p.id === planArg) ?? null
  const thisMonth = monthOf(day)
  const since = `${shiftMonth(thisMonth, -months)}-01`
  let rows: Obj[] = []
  if (existsSync(dbPath)) {
    rows = withDb(dbPath, (db) => (db.tables().has('cost_events')
      ? db.all('SELECT ts, day, usd FROM cost_events WHERE day >= ? AND day <= ? ORDER BY ts', since, day) : []), { readOnly: true })
  }
  const base = { months, plan: current?.id ?? null, plans: list, unknown_plan: planArg && !current ? planArg : null }
  if (!rows.length) return { ...base, empty: true }

  const first = String(rows[0].day)
  const byMonth = new Map<string, number>()
  for (const r of rows) byMonth.set(monthOf(String(r.day)), (byMonth.get(monthOf(String(r.day))) ?? 0) + Number(r.usd || 0))
  const table: { month: string, usd: number, complete: boolean, projected_usd: number | null }[] = []
  for (let m = shiftMonth(thisMonth, -months); m <= thisMonth; m = shiftMonth(m, 1)) {
    if (m < monthOf(first)) continue
    const usd = byMonth.get(m) ?? 0
    const complete = m < thisMonth && !(m === monthOf(first) && first.slice(8) !== '01')    // a month you started part-way is partial
    let projected: number | null = null
    if (m === thisMonth) {
      const elapsed = Number(day.slice(8)) - (m === monthOf(first) ? Number(first.slice(8)) - 1 : 0)
      if (elapsed >= MIN_DAYS_TO_PROJECT) projected = usd / elapsed * daysIn(m)
    }
    table.push({ month: m, usd: round2(usd), complete, projected_usd: projected === null ? null : round2(projected) })
  }
  const full = table.filter((t) => t.complete)
  const now = table.find((t) => t.month === thisMonth)
  let typical: number | null = null
  let basis = ''
  if (full.length) {
    typical = full.reduce((a, t) => a + t.usd, 0) / full.length
    basis = `average of ${full.length} full month${full.length === 1 ? '' : 's'}`
  } else if (now?.projected_usd != null) {
    typical = now.projected_usd
    basis = 'this month so far, projected to the month end'
  }
  const events = rows.map((r) => ({ t: parseTs(r.ts) ?? 0, usd: Number(r.usd || 0) })).filter((e) => e.t > 0)
  const peak5h = round2(peakWindow(events, 5 * 3600))
  const peakWeek = round2(peakWindow(events, 7 * 86400))

  const out: Obj = { ...base, typical_usd: typical === null ? null : round2(typical), basis, by_month: table,
    peak_5h_usd: peak5h, peak_week_usd: peakWeek }
  if (typical === null) return { ...out, too_early: true }

  const { fmt, code, symbol, rate } = CostEngine.display()
  const subs = list.filter((p) => p.kind === 'subscription')
  // what a month costs: the work at API prices on a metered plan, plus the seat on Enterprise
  const monthly = (p: Plan) => (p.kind === 'subscription' ? p.usd_per_month : typical! + p.usd_per_month)
  out.options = list.filter((p) => p.kind !== 'enterprise' || p.id === current?.id).map((p) => ({ id: p.id, name: p.name, kind: p.kind,
    monthly_usd: round2(monthly(p)), vs_payg_usd: round2(monthly(p) - typical!),
    value_ratio: p.kind === 'subscription' && p.usd_per_month ? Math.round(typical! / p.usd_per_month * 10) / 10 : null }))

  // a monthly spend cap, in the display currency: room for the busiest month, not for a runaway one
  const headroom = Math.max(0, Math.min(200, numArg(args, '--headroom', 25)))
  const busiest = Math.max(typical, ...full.map((t) => t.usd), now?.projected_usd ?? 0)
  const cap = roundUp(busiest * rate * (1 + headroom / 100))
  out.spend_cap = { amount: cap, currency: code, symbol, usd: round2(cap / rate), busiest_month_usd: round2(busiest), headroom_pct: headroom }
  const capText = formatMoney(cap, symbol)
  const cheaper = subs.filter((p) => p.usd_per_month < typical!)
  const lines: string[] = []
  let verdict: string
  if (current?.kind === 'enterprise') {
    verdict = 'spend_cap'
    lines.push(`On ${current.name} your work is billed at API prices: about ${fmt(typical)} a month (${basis})` +
      (current.usd_per_month ? `, ${fmt(current.usd_per_month + typical)} with the seat.` : '.'))
  } else if (!current || current.kind === 'metered') {
    if (!cheaper.length) {
      verdict = 'stay'
      lines.push(`Your work costs about ${fmt(typical)} a month at API prices, less than any subscription${subs[0] ? ` (from ${fmt(subs[0].usd_per_month)})` : ''}: pay-as-you-go is the better deal.`)
    } else {
      verdict = 'consider_subscription'
      const best = cheaper[0]
      lines.push(`Your work costs about ${fmt(typical)} a month at API prices. ${cheaper.map((p) => `${p.name} (${fmt(p.usd_per_month)})`).join(', ')} ` +
        `cost${cheaper.length === 1 ? 's' : ''} less: up to ${fmt(typical - best.usd_per_month)} a month saved on ${best.name}, if its usage limits cover you.`)
      lines.push(`Limits bite on bursts: your heaviest 5 hours used ${fmt(peak5h)} of API-priced work and your heaviest week ${fmt(peakWeek)}. ` +
        'If a plan keeps stopping you mid-task, the next one up is still cheaper than pay-as-you-go while its price is below your monthly spend.')
    }
  } else {
    const ratio = current.usd_per_month ? typical / current.usd_per_month : 0
    if (ratio >= 1) {
      verdict = 'good_value'
      lines.push(`${current.name} costs ${fmt(current.usd_per_month)} and you used about ${fmt(typical)} of API-priced work a month: it paid for itself ${Math.round(ratio * 10) / 10}x over.`)
    } else {
      verdict = 'overpaying'
      const alt = [...subs.filter((p) => p.usd_per_month < current.usd_per_month && p.usd_per_month >= typical)]
      lines.push(`${current.name} costs ${fmt(current.usd_per_month)}, but your work came to about ${fmt(typical)} a month at API prices ` +
        `(${Math.round(ratio * 100)}% of the price).`)
      lines.push(alt.length
        ? `${alt[0].name} at ${fmt(alt[0].usd_per_month)} would still cost more than you use: about ${fmt(current.usd_per_month - alt[0].usd_per_month)} a month back.`
        : `Pay-as-you-go would have cost about ${fmt(typical)}: ${fmt(current.usd_per_month - typical)} a month back, if your heavy days fit.`)
    }
  }
  if (current && current.kind !== 'subscription') {
    lines.push(`A monthly spend cap of ${capText} fits your use: your busiest month came to ${fmt(busiest)} at API prices, and ${headroom}% on top ` +
      `covers a heavy month while still stopping a runaway one (a loop, an agent left running). Your heaviest week was ${fmt(peakWeek)}.`)
    lines.push((current.kind === 'enterprise'
      ? 'Your organisation\'s admin sets the spend limit: ask for this one, or set it yourself if you are the admin. '
      : 'Set it as the monthly spend limit in the Claude Console. ') +
      'till only sees Claude Code on this machine, so add what you spend elsewhere on the same account.')
  }
  if (!current) {
    lines.push('That assumes you pay per token. On a subscription or Enterprise? Say which (--plan pro, max5, max20 or enterprise, or ' +
      'AGENTARIUM_PLAN) to see whether it pays for itself, or the spend cap to set.')
  }
  return { ...out, verdict, advice: lines }
}

export function markdown(r: Obj): string {
  const { fmt } = CostEngine.display()
  const L = ['# all-you-can-eat: are you on the right plan?', '']
  if (r.unknown_plan) L.push(`_Unknown plan "${r.unknown_plan}": use one of ${r.plans.map((p: Plan) => p.id).join(', ')} (or add it to ~/.agentarium/plans.json)._`, '')
  if (r.empty) {
    L.push('Nothing recorded yet. till prices each Claude Code session as you work; come back after a week or two.')
    return L.join('\n')
  }
  L.push('| Month | Spend at API prices |', '|---|---:|')
  for (const m of r.by_month) L.push(`| ${m.month}${m.complete ? '' : ' (part)'} | ${fmt(m.usd)}${m.projected_usd != null ? ` (on course for ${fmt(m.projected_usd)})` : ''} |`)
  L.push('')
  if (r.too_early) {
    L.push(`Not enough history yet to call a typical month (${MIN_DAYS_TO_PROJECT}+ days needed).`)
    return L.join('\n')
  }
  L.push(`**A typical month: ${fmt(r.typical_usd)}** (${r.basis}). Heaviest 5 hours ${fmt(r.peak_5h_usd)}, heaviest week ${fmt(r.peak_week_usd)}.`, '')
  // on Enterprise the subscriptions aren't a choice you make: the cap is the answer
  if (r.verdict !== 'spend_cap') {
    L.push('| Plan | A month costs | vs pay-as-you-go |', '|---|---:|---:|')
    for (const o of r.options) {
      const mark = o.id === r.plan ? ' (yours)' : ''
      L.push(`| ${o.name}${mark} | ${fmt(o.monthly_usd)} | ${o.kind === 'metered' ? '—' : `${o.vs_payg_usd > 0 ? '+' : ''}${fmt(o.vs_payg_usd)}`} |`)
    }
    L.push('')
  }
  const kind = r.plans.find((p: Plan) => p.id === r.plan)?.kind
  if (r.spend_cap && kind && kind !== 'subscription') L.push(`**A monthly spend cap: ${formatMoney(r.spend_cap.amount, r.spend_cap.symbol)}.**`, '')
  for (const a of r.advice) L.push(`- ${a}`)
  L.push('', r.verdict === 'spend_cap'
    ? '_Spend is priced at API rates. Your organisation\'s own rates and limits are with its admin; set your plan with --plan or AGENTARIUM_PLAN._'
    : '_Spend is priced at API rates whatever you pay with. Subscriptions have usage limits; check current prices and limits on claude.com/pricing, ' +
      'and set your plan with --plan or AGENTARIUM_PLAN._')
  return L.join('\n')
}

export function main(args: string[]): number {
  if (!useCurrency(args)) return 2
  const r = build(args)
  write(args.includes('--json') ? JSON.stringify(r, null, 2) : markdown(r))
  return 0
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2))
