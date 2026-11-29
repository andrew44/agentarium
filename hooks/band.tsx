// agentarium's mod (https://code.claude.com/docs/en/plugins/mods/interface): its row in the band,
// the strip directly above the prompt box where each mod draws a row (AbovePrompt). It shows the
// status line's numbers where Claude Code draws no status line (the `statusLine` setting's command):
//   * Claude desktop app (and mobile): the row in the band.
//   * VS Code: the row in the band, and the same line pinned as this plugin's status line entry,
//     under the prompt box ($.ui.status).
//   * Terminal: no row; the CLI status line is scripts/statusline.ts itself.
// The row looks forward, not back: under the line sits the outlook (what the next steps will cost,
// the budget left and how many steps it buys, what a cold cache would cost, and the one change that
// saves most), so it stops spend before it happens instead of reporting it afterwards.
// The numbers come from scripts/statusline.ts --json, fed the same figures the CLI status line
// gets ($.session.usage), so both show the same line. A timer started at session.start redraws
// the cache countdown each second and re-reads the numbers when the transcript grows mid-turn.
// If statusline.ts can't run (no shell or Node.js 22.18+ the app can start), the row shows the
// engine's own figures instead and says why once in the transcript (the details: claude --debug).
// Off with `agentarium statusline --band-off` or AGENTARIUM_BAND=off (statusline.ts decides).
// This is the plugin's one hooks module, so it also registers the pane (hooks/pane.tsx).
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Line } from '../types'
import { bar, budgetLevel, budgetText, dot, health, mark, ring, THEME, timer, tipAction } from './lens'
import type { Level } from './lens'
import { registerPane, startPane } from './pane'

// The numbers from statusline.ts --json: written here, read by the band and the pane (pane.tsx).
const line = atom({ plugin: 'agentarium', key: 'line' } as const, null)

const REFRESH_MS = 3000          // mid-turn: at most one statusline.ts run per 3s

// $.process.run starts argv[0] itself (no shell), on the app's own PATH: on Windows that has no
// `sh` (hooks.json's commands get Git Bash from Claude Code; this doesn't), so try these in turn.
// Windows tries Git Bash before the PATH: `bash` there is often C:\Windows\System32\bash.exe, WSL's,
// which can't see a C:\ path and answers 127.
const SHELLS = ['sh', 'bash']
const GIT_BASHES = ['C:/Program Files/Git/bin/bash.exe', 'C:/Program Files (x86)/Git/bin/bash.exe']
const NOT_RUN = [126, 127]       // the shell started but couldn't find or run run.sh: try the next

let lastRun = 0
let seenMtime = 0
let statusShown = false
let shell: string | null = null   // the first of SHELLS that started
let told = false                  // said once why the band fell back

function human(n: number) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(Math.round(n))
}

/** The line from the engine's own figures, for when statusline.ts can't run: no cache timer,
 *  the cost in dollars (the configured currency lives in statusline.ts). */
function fallbackLine(model: string, usage: { context: { percent?: number | null, tokens?: number | null },
  cost?: { usd: number } | null }): Line {
  const pct = usage.context.percent ?? 0
  const width = 12
  const filled = Math.round((pct / 100) * width)
  return {
    show: true, model, pct,
    level: pct >= 90 ? 'red' : pct >= 75 ? 'yellow' : 'green',
    gauge: '━'.repeat(filled) + '─'.repeat(width - filled),
    tokens: human(usage.context.tokens ?? 0),
    cost: usage.cost ? `~$${usage.cost.usd.toFixed(2)}` : '',
    cold_at: null,
  }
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
async function runScript($: EngineInterface, args: string[], stdin: string) {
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

/** The line as plain text (VS Code's status line has no colours), then the outlook. */
function plainLine(b: Line, nowSec: number) {
  const t = timer(b, nowSec)
  const pct = `${Math.round(b.pct ?? 0)}%`
  const parts = [`✦ ${b.model ?? ''}`.trim(), `${b.gauge ?? ''} ${pct} ctx${b.level === 'red' ? ' ▲' : ''}`,
    `${b.tokens ?? ''} tok`, b.cost ?? '', t.text === '--:--' || t.caption !== 'cache cold'
      ? `${t.icon} ${t.text} cache` : `${t.icon} cache cold`]
  const o = b.outlook
  if (o) {
    parts.push(`next ${o.steps} ~${o.forecast}`)
    if (o.budget) parts.push(budgetText(o).figure)
    const action = tipAction(o, t)
    if (action && o.tip) parts.push(`→ ${action} saves ~${o.tip.saves}`)
    if (o.saved) parts.push(`sommelier saved ${o.saved}`)
  }
  return parts.join('  ·  ')
}

/** Surfaces showing this session that don't draw the status line. */
async function appSurfaces($: EngineInterface) {
  return (await $.session.surfaces()).filter(s => s !== 'terminal')
}

/** Re-read the numbers from statusline.ts, with the figures the CLI status line gets. */
async function refresh($: EngineInterface) {
  lastRun = Date.now()
  let model = ''
  let usage: Awaited<ReturnType<EngineInterface['session']['usage']>> | undefined
  try {
    const apps = await appSurfaces($)
    const [sid, info, m, u] = await Promise.all(
      [$.session.id(), $.session.info(), $.session.model(), $.session.usage()])
    model = m
    usage = u
    const payload = {
      session_id: sid,
      transcript_path: info.transcriptPath,
      model: { id: model },
      context_window: { used_percentage: usage.context.percent, context_window_size: usage.context.window,
        current_context_tokens: usage.context.tokens },
      cost: usage.cost ? { total_cost_usd: usage.cost.usd } : undefined,
    }
    // --band: an app shows the band here, so statusline.ts's after-reply message stays quiet
    const args = ['statusline.ts', '--json']
    const { exitCode, stdout, stderr } = await runScript($, apps.length ? [...args, '--band', sid] : args,
      JSON.stringify(payload))
    const data = exitCode === 0 && stdout.trim() ? JSON.parse(stdout) as Line : null
    if (!data || !('show' in data)) {             // no output: no Node.js 22.18+, or the script failed
      throw new Error(`statusline.ts gave no numbers (exit ${exitCode})${stderr.trim() ? `: ${stderr.trim()}` : ''}`)
    }
    await update($, line, () => data)
  } catch (err) {
    // never get in the way: draw the engine's own figures, and say once why
    $.ui.log(`agentarium band: ${String(err)}`, { to: 'debug' })
    if (!told && (await appSurfaces($).catch(() => [])).length) {
      told = true
      $.ui.log(`agentarium: the band is showing Claude Code's own figures (no cache timer, cost in $): ` +
        `${err instanceof Error ? err.message : String(err)}`)
    }
    if (usage) {
      const fallback = fallbackLine(model, usage)
      await update($, line, b => (b?.show === false ? b : fallback)).catch(() => {})
    }
  }
}

/** Each second: redraw the countdown, and re-read the numbers when the transcript grew. */
async function tick($: EngineInterface) {
  const apps = await appSurfaces($)
  if (!apps.length) return                        // terminal only: the CLI status line does this
  $.ui.invalidate('ui.render')
  const b = await read($, line)
  if (apps.includes('vscode') && b?.show) {
    $.ui.status(plainLine(b, (await $.clock.now()) / 1000))
    statusShown = true
  } else if (statusShown) {
    $.ui.status(undefined)
    statusShown = false
  }
  if (Date.now() - lastRun < REFRESH_MS) return
  try {
    const { transcriptPath } = await $.session.info()
    const { mtimeMs } = await $.fs.stat(transcriptPath)
    if (mtimeMs !== seenMtime) {
      seenMtime = mtimeMs
      await refresh($)
    }
  } catch {
    // no transcript yet
  }
}

export const register: Register = on => {
  registerPane(on)                 // the pane: hooks/pane.tsx
  lastRun = 0
  seenMtime = 0
  statusShown = false
  shell = null
  told = false

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    void startPane($, e.surface).catch(err => $.ui.log(`agentarium pane: ${String(err)}`, { to: 'debug' }))
    void refresh($)
    $.clock.every(1000, () => tick($))            // stops on a reload; the new module starts its own
    return started
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    void refresh($)
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface === 'terminal' || e.props.hasSurvey) return next(e)
    const b = await read($, line)
    if (!b || !b.show) return next(e)
    const { Box, Text, Svg } = $.ui.resolve(e)
    const t = timer(b, (await $.clock.now()) / 1000)
    const pct = Math.round(b.pct ?? 0)
    const level: Level = b.level ?? 'green'
    const estimated = (b.cost ?? '').startsWith('~')
    const state = health(b, t)
    const tone = (l: Level | undefined) => (l && l !== 'green' ? THEME[l] : undefined)

    // A stat: its figure, and a small caption under it.
    const stat = (key: string, figure: JSX.Element, caption: string, color?: string) => (
      <Box key={key} flexDirection="column">
        {figure}
        <Text size="caption" color={color} dimColor={!color}>{caption}</Text>
      </Box>
    )
    const row = (key: string, children: (JSX.Element | null | undefined | false | '')[]) => (
      <Box key={key} flexDirection="row" flexWrap="wrap" alignItems="center" columnGap="lg" rowGap="sm" paddingX="sm">{children}</Box>
    )

    // The outlook: what's coming, and what to do about it. The one saving to make stands out as a callout.
    const outlookRow = () => {
      const o = b.outlook
      if (!o) return null
      const coldNow = t.caption === 'cache cold'
      const risk = o.at_risk && (coldNow
        ? stat('risk', <Text weight="semibold" tabular color={THEME.red}>+{o.at_risk}</Text>, 'cache cold · next prompt', THEME.red)
        : stat('risk', <Text weight="semibold" tabular color={tone(t.level)}>{o.at_risk}</Text>,
          'at risk if the cache goes cold', t.level === 'red' ? THEME.red : undefined))
      const bt = o.budget && budgetText(o)
      const bl = budgetLevel(o)
      const action = tipAction(o, t)
      return row('outlook', [
        stat('forecast', <Text weight="semibold" tabular>{o.forecast}</Text>, `next ${o.steps} steps · forecast`),
        bt && stat('budget', <Text weight="semibold" tabular color={bl && THEME[bl]}>{bt.figure}</Text>, bt.caption, bl && THEME[bl]),
        risk,
        o.tip && action && (
          <Box key="tip" flexDirection="column" borderStyle="round" borderColor="claude" paddingX="sm">
            <Text weight="semibold" wrap="end"><Text color="claude">→ </Text>{action}<Text dimColor> saves ~{o.tip.saves}</Text></Text>
            <Text size="caption" dimColor>{o.tip.why}</Text>
          </Box>
        ),
        o.saved && stat('saved', <Text weight="semibold" tabular color={THEME.green}>{o.saved}</Text>, 'saved by sommelier · this session'),
      ])
    }

    // `await next(e)` among the children: before v2.1.323 the band was one shared drawing, and
    // this keeps the rows of the mods after this one there.
    return (
      <Box flexDirection="column" rowGap="xs">
        {row('now', [
          stat('model',
            <Box flexDirection="row" alignItems="center" gap="xs">
              <Svg source={mark(14)} alt="agentarium" width={14} height={14} />
              <Text weight="semibold" wrap="end">{b.model ?? ''}</Text>
            </Box>,
            'model'),
          stat('context',
            <Box flexDirection="row" alignItems="center" gap="sm">
              <Svg source={bar(pct)} alt={`Context window ${pct}% full`} width={96} height={8} />
              <Text weight="semibold" tabular color={tone(level)}>{pct}%</Text>
            </Box>,
            level === 'red' ? 'context · compact soon' : level === 'yellow' ? 'context · filling up' : 'context',
            tone(level)),
          stat('tokens', <Text weight="semibold" tabular>{b.tokens ?? ''}</Text>, 'tokens'),
          stat('cost', <Text weight="semibold" tabular>{estimated ? (b.cost ?? '').slice(1) : b.cost ?? ''}</Text>,
            estimated ? 'spent · est.' : 'spent'),
          stat('cache',
            <Box flexDirection="row" alignItems="center" gap="xs">
              <Svg source={ring(t.frac, t.level)} alt={`Prompt cache: ${t.caption}, ${t.text} left`} width={14} height={14} />
              <Text weight="semibold" tabular color={t.level ? THEME[t.level] : undefined} dimColor={!t.level}>{t.text}</Text>
            </Box>,
            t.caption, t.level === 'red' ? THEME.red : undefined),
          stat('health',
            <Box flexDirection="row" alignItems="center" gap="xs">
              <Svg source={dot(state.level)} alt={`agentarium: ${state.word}`} width={10} height={10} />
              <Text weight="medium" color={tone(state.level)}>{state.word}</Text>
            </Box>,
            'agentarium'),
        ])}
        {outlookRow()}
        {await next(e)}
      </Box>
    )
  })
}
