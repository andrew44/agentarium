// What the band (hooks/band.tsx) and the pane (hooks/pane.tsx) share: the helpers that turn the
// status line's numbers (the `line` session value) into words, colours and pictures. Not a hooks
// module itself: both import it, so they never disagree. The engine reads each module's state
// references from its own file, so each declares `line` itself.
import type { Line, Outlook } from '../types'

export type Level = 'green' | 'yellow' | 'red'
// The app theme's own colours where it has one, so both sit right in light and dark.
export const THEME: Record<Level, 'success' | 'warning' | 'error'> = { green: 'success', yellow: 'warning', red: 'error' }
// The pictures can't read the theme: mid tones that hold on either ground.
export const RING: Record<Level, string> = { green: '#2FB673', yellow: '#E8A317', red: '#E5484D' }

const DEFAULT_ICONS = ['●', '◑', '○']

export function mmss(seconds: number) {
  const t = Math.max(0, Math.floor(seconds))
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`
}

export type Timer = { frac: number, level: Level | undefined, icon: string, text: string, caption: string }

/** The cache countdown at `nowSec`: how much is left (0-1), its colour, icon, text and caption. */
export function timer(b: Line, nowSec: number): Timer {
  const [full, half, empty] = (b.icons?.length === 3 ? b.icons : DEFAULT_ICONS) as [string, string, string]
  if (b.cold_at == null) {
    return { frac: 0, level: undefined, icon: empty, text: '--:--', caption: 'no cache yet' }
  }
  const rem = Math.max(0, b.cold_at - nowSec)
  const frac = b.ttl ? Math.min(1, rem / b.ttl) : 0
  if (rem <= 0) return { frac: 0, level: 'red', icon: empty, text: mmss(0), caption: 'cache cold' }
  if (frac > 0.75) return { frac, level: 'green', icon: full, text: mmss(rem), caption: 'cache warm' }
  if (frac > 0.25) return { frac, level: 'yellow', icon: half, text: mmss(rem), caption: 'cache cooling' }
  return { frac, level: 'red', icon: empty, text: mmss(rem), caption: 'cache going cold' }
}

/** The countdown ring: an arc that runs down as the cache cools. */
export function ring(frac: number, level: Level | undefined) {
  const r = 7
  const c = 2 * Math.PI * r
  const arc = frac > 0 && level
    ? `<circle cx="10" cy="10" r="${r}" fill="none" stroke="${RING[level]}" stroke-width="3" stroke-linecap="round" ` +
      `stroke-dasharray="${(frac * c).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 10 10)"/>`
    : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20">` +
    `<circle cx="10" cy="10" r="${r}" fill="none" stroke="#8A8F98" stroke-opacity="0.3" stroke-width="3"/>${arc}</svg>`
}

/** The context bar: a rounded track filled to `pct` with the terminal gauge's green -> amber -> red, with
 *  ticks where it turns amber (75%) and red (90%), so the fill reads against the thresholds. */
export function bar(pct: number, w = 96) {
  const h = 8
  const fill = Math.max(0, Math.min(100, pct)) / 100 * w
  const tick = (at: number) => `<rect x="${(at * w - 0.5).toFixed(1)}" y="1" width="1" height="${h - 2}" fill="#FFFFFF" fill-opacity="0.55"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs>` +
    `<linearGradient id="g" x1="0" x2="${w}" y1="0" y2="0" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0.5" stop-color="${RING.green}"/><stop offset="0.75" stop-color="${RING.yellow}"/>` +
    `<stop offset="0.9" stop-color="${RING.red}"/></linearGradient></defs>` +
    `<rect width="${w}" height="${h}" rx="${h / 2}" fill="#8A8F98" fill-opacity="0.25"/>` +
    (fill > 0 ? `<rect width="${Math.max(h, fill).toFixed(1)}" height="${h}" rx="${h / 2}" fill="url(#g)"/>` : '') +
    tick(0.75) + tick(0.9) + `</svg>`
}

// agentarium's colour: Claude's own terracotta, so the mark sits with the app around it.
export const BRAND = '#D97757'

/** agentarium's mark: a glass dome over a sprout (a terrarium for agents), in the brand colour. */
export function mark(size = 16) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 16 16">` +
    `<path d="M2.5 13.5V8a5.5 5.5 0 0 1 11 0v5.5" fill="${BRAND}" fill-opacity="0.14" stroke="${BRAND}" stroke-width="1.4" stroke-linecap="round"/>` +
    `<path d="M1.5 13.5h13" stroke="${BRAND}" stroke-width="1.6" stroke-linecap="round"/>` +
    `<path d="M8 13V9.2" stroke="${RING.green}" stroke-width="1.3" stroke-linecap="round"/>` +
    `<path d="M8 10.2c-.2-1.7-1.4-2.6-3-2.6.1 1.6 1.2 2.6 3 2.6Z" fill="${RING.green}"/>` +
    `<path d="M8 9.4c.2-1.5 1.3-2.4 2.8-2.4-.1 1.5-1.1 2.4-2.8 2.4Z" fill="${RING.green}"/></svg>`
}

/** A status dot, filled in a level's colour with a soft halo. */
export function dot(level: Level, size = 10) {
  const c = RING[level]
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 10 10">` +
    `<circle cx="5" cy="5" r="5" fill="${c}" fill-opacity="0.25"/><circle cx="5" cy="5" r="3" fill="${c}"/></svg>`
}

/** The session at a glance: red when something needs doing now (context nearly full, cache cold with a
 *  cost waiting, over budget), amber when something is worth watching, green otherwise. */
export function health(b: Line, t: Timer): { level: Level, word: string } {
  const o = b.outlook
  const budget = o ? budgetLevel(o) : undefined
  const cold = t.caption === 'cache cold' && Boolean(o?.at_risk)
  if (b.level === 'red' || budget === 'red' || cold) return { level: 'red', word: 'act now' }
  if (b.level === 'yellow' || budget === 'yellow' || t.level === 'red') return { level: 'yellow', word: 'worth a look' }
  return { level: 'green', word: 'all clear' }
}

/** The tip's words: a warm-cache tip names the time left, which only the app knows to the second. */
export function tipAction(o: Outlook, t: Timer) {
  if (!o.tip) return ''
  if (o.tip.kind === 'warm') return t.caption === 'cache cold' ? '' : `reply within ${t.text}`
  return o.tip.action
}

/** The budget's figure and caption: '£1.20 left' / 'budget today · ~30 steps'. */
export function budgetText(o: Outlook) {
  const b = o.budget!
  const when = b.kind === 'daily' ? 'today' : b.kind === 'task' ? 'this task' : 'this session'
  if (b.over) return { figure: `${b.limit} spent`, caption: `budget ${when} · over` }
  const steps = b.steps_left === null ? '' : ` · ~${b.steps_left} step${b.steps_left === 1 ? '' : 's'}`
  // haggle's agreed price: keep the price in view, "£0.80 of £2.00 left"
  return { figure: b.kind === 'task' ? `${b.left} of ${b.limit} left` : `${b.left} left`, caption: `budget ${when}${steps}` }
}

/** How tight the budget is: amber when it won't last the forecast or is 80% gone, red when over. */
export function budgetLevel(o: Outlook): Level | undefined {
  if (!o.budget) return undefined
  if (o.budget.over) return 'red'
  return (o.budget.steps_left ?? Infinity) < o.steps || o.budget.used_pct >= 80 ? 'yellow' : undefined
}
