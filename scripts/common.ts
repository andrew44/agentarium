/** Small command-line helpers shared by the intelligence-engine tools (split-the-bill, bazaar, crystal-ball, deadwood, blinkers,
 *  pack-light, ballast, waffle, cold-snap, parrot, all-you-can-eat). */
import { currencyCode } from '../agentarium/services/cost.ts'
import { argValue, today } from '../agentarium/util.ts'
import { shiftDay } from '../agentarium/engine/ledger.ts'

/** --currency USD|EUR|GBP for this run. False (and a message) for an unknown currency. */
export function useCurrency(args: string[]): boolean {
  const cur = argValue(args, '--currency')
  if (!cur) return true
  const c = currencyCode(cur)
  if (!c) {
    process.stderr.write(`unknown currency ${JSON.stringify(cur)}: use GBP, USD or EUR\n`)
    return false
  }
  process.env.AGENTARIUM_CURRENCY = c
  return true
}

/** A number option (`--devs 10`, `--input 1.5k`, `--tokens 2m`), or the fallback when missing or not a number. */
export function numArg(args: string[], name: string, fallback: number): number {
  const raw = argValue(args, name)
  if (raw === null) return fallback
  const s = String(raw).replace(/[,_£€$%]/g, '')
  // multiplied, not padded with zeros: "1.5k" is 1,500, not 1.5000
  const unit = /^(.*?)([km])$/i.exec(s)
  const v = unit ? Number(unit[1]) * (unit[2].toLowerCase() === 'k' ? 1e3 : 1e6) : Number(s)
  return Number.isFinite(v) ? v : fallback
}

/** Every value of a repeatable option (`--db a --db b`). */
export function allArgs(args: string[], name: string): string[] {
  const out: string[] = []
  args.forEach((a, i) => {
    if (a === name && i + 1 < args.length) out.push(args[i + 1])
    else if (a.startsWith(name + '=')) out.push(a.slice(name.length + 1))
  })
  return out
}

/** [since, until] for --month YYYY-MM, else the last --days N (default `days`; 0 = all time). */
export function period(args: string[], days = 30): { since: string, until: string, label: string, days: number } {
  const month = argValue(args, '--month')
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    const [y, m] = month.split('-').map(Number)
    const last = new Date(y, m, 0).getDate()
    return { since: `${month}-01`, until: `${month}-${String(last).padStart(2, '0')}`, label: month, days: last }
  }
  const n = Math.max(0, Math.trunc(numArg(args, '--days', days)))
  const end = today()
  return { since: n ? shiftDay(end, n - 1) : '0000-00-00', until: end, label: n ? `last ${n} days` : 'all time', days: n }
}

/** The period of the same length just before (the calendar month before, for --month). */
export function previous(p: { since: string, days: number, label: string }): { since: string, until: string } | null {
  if (!p.days || p.since === '0000-00-00') return null
  if (/^\d{4}-\d{2}$/.test(p.label)) {
    const [y, m] = p.label.split('-').map(Number)
    const d = new Date(y, m - 2, 1)
    const prev = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    return { since: `${prev}-01`, until: shiftDay(`${p.label}-01`, 1) }
  }
  return { since: shiftDay(p.since, p.days), until: shiftDay(p.since, 1) }
}

export const round2 = (v: number) => Math.round(v * 100) / 100
/** JSON.stringify replacer: money fields (`usd`, `*_usd`) to two decimal places. Round only on output, so sums keep full precision. */
export const money2 = (key: string, v: unknown) => (typeof v === 'number' && (key === 'usd' || key.endsWith('_usd')) ? round2(v) : v)
export const pctChange = (a: number, b: number) => (b ? Math.round((a - b) / b * 1000) / 10 : null)
export const write = (s: string) => process.stdout.write(s.endsWith('\n') ? s : s + '\n')

/** Claude Code transcripts changed in the last `days` days, newest first (agentarium/engine/transcripts.ts). */
export { recentTranscripts } from '../agentarium/engine/transcripts.ts'
