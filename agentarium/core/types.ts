/**
 * The common hook and mod types: what every platform's hook event is translated into, what a hook
 * gets to work with, and what it can decide. Nothing here knows Claude Code's or Copilot's formats;
 * the adapters (agentarium/adapters) translate in both directions.
 *
 *   HookEvent     the shared events (a platform may have only some of them)
 *   HookInput     one event, translated: session, tool call, prompt, transcript, the raw payload
 *   HookContext   what a handler may use: the adapter, the database, a logger, its own settings
 *   Decision      what a handler decided (allow, warn, context, ask, deny, block, interrupt, replace ...)
 *   ModDefinition one helper: its id, settings, dependencies, the events it subscribes to and its code
 */
import type { ToolCall, ToolKind } from '../engine/evidence.ts'
import type { PlatformAdapter, ToolOutput } from '../platform/adapter.ts'
import type { Capability } from '../platform/capabilities.ts'
import type { Obj } from '../util.ts'

/** The shared hook events, in the order a session meets them. */
export const HOOK_EVENTS = ['session_start', 'prompt', 'tool_call', 'tool_result', 'subagent_end', 'compact', 'notification',
  'turn_end', 'session_end'] as const
export type HookEvent = typeof HOOK_EVENTS[number]

export const isHookEvent = (v: unknown): v is HookEvent => typeof v === 'string' && (HOOK_EVENTS as readonly string[]).includes(v)

/** The platforms agentarium has adapters for. A mod lists the ones it runs on. */
export const PLATFORMS = ['claude-code', 'copilot', 'vscode'] as const
export type Platform = typeof PLATFORMS[number]

/** One hook event, translated by the platform's adapter. Read-only by convention. */
export type HookInput = {
  readonly event: HookEvent
  /** The adapter's name: claude-code, copilot, vscode, or the source as given for an unknown platform. */
  readonly platform: string
  readonly sessionId: string
  readonly cwd: string | null
  /** tool_call and tool_result: the call, normalised (kind, path, command). Null for other events. */
  readonly tool: ToolCall | null
  /** The tool's own name and arguments as the platform sent them ('' and {} when there is no tool). */
  readonly toolName: string
  readonly toolInput: Obj
  /** prompt: what the user typed ('' for other events). Never stored unless the user opted in. */
  readonly prompt: string
  /** A transcript file the platform pointed at, or null. Only Claude Code's is a format agentarium reads. */
  readonly transcript: string | null
  /** The payload exactly as the platform sent it: for the few fields no shared one covers. */
  readonly payload: Obj
}

/** What a hook can decide. The adapter turns each into the platform's own output, or the nearest it has. */
export type Action = 'allow' | 'warn' | 'context' | 'ask' | 'deny' | 'block' | 'interrupt' | 'replace' | 'terminal' | 'native'

export type Decision =
  | { action: 'allow' }
  /** warn: a notice for the user. context: a note for the model. terminal: a desktop or terminal notification. */
  | { action: 'warn' | 'context' | 'terminal', message: string }
  /** ask: confirm the tool call first. deny: refuse it. block: pause the prompt. interrupt: end the turn. */
  | { action: 'ask' | 'deny' | 'block' | 'interrupt', message: string }
  /** tool_result: show the model this in place of what the call returned (the call has already run). */
  | { action: 'replace', output: ToolOutput }
  /** Output the adapter already built for something no shared action covers yet. */
  | { action: 'native', output: Obj }

/** A handler may return one decision, several, or nothing (allow). */
export type Outcome = Decision | Decision[] | null | undefined | void

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** Hooks never write to the screen: the logger writes to <db>.err (warnings and errors) and, with
 *  AGENTARIUM_DEBUG=1, everything to stderr as well. */
export type Logger = {
  debug(msg: string): void
  info(msg: string): void
  warn(msg: string): void
  error(msg: string, err?: unknown): void
}

export type HookContext = {
  readonly adapter: PlatformAdapter
  readonly dbPath: string
  /** The mod this handler belongs to ('' for a hook run on its own). */
  readonly mod: string
  readonly log: Logger
  /** Append a row to one of the guard event tables (engine/events.ts), with session_id and source filled in. */
  record(table: string, fields: Record<string, string | number | null>): void
  /** A setting this mod declared, validated: the value in effect (environment, config file or profile), else its default. */
  setting(env: string): string
  /** Another mod's documented interface. Only mods listed in dependsOn can be used. */
  use<T = unknown>(id: string): Promise<T>
}

export type HookHandler = (input: HookInput, ctx: HookContext) => Outcome | Promise<Outcome>

/** One setting a mod reads. `values` makes it a choice; `number` a number with optional bounds. */
export type SettingSpec = {
  env: string
  about: string
  default: string
  values?: readonly string[]
  number?: { min?: number, max?: number }
}

/** A mod subscribing one of its handlers to an event. */
export type Subscription = {
  event: HookEvent
  /** The handler's name in the module's `hooks` (also the script's mode word, e.g. `diet.ts measure`). */
  run: string
  /** Where it runs. `all`: every platform, including one agentarium has no adapter for (till records any assistant). */
  platforms: readonly Platform[] | 'all'
  /** Tool events: only for calls of these kinds (shell, read, code_edit ...). Platform-neutral. */
  kinds?: readonly ToolKind[]
  /** Only when the event's subject matches: the tool's own name for tool events, the notification type
   *  for notifications. Exact names separated by |. */
  match?: string
  /** Lower runs first. Within an event the order decides which decision is seen first. */
  order: number
  /** Platform features the handler needs. On a platform without one the handler is skipped, never simulated. */
  requires?: readonly Capability[]
  /** Arguments after the script name when the handler runs in a process of its own (scripts that must stay
   *  self-contained, such as statusline.ts). The dispatcher never runs these in-process. */
  process?: string
  /** Seconds the platform should allow, when more than the event's default. */
  timeout?: number
  /** Milliseconds this step may take before the controller stops waiting for it, when the event's
   *  default (core/limits.ts STEP_LIMITS) doesn't suit it. */
  limitMs?: number
  /** A prompt handler that can pause the prompt (for `controller.ts explain` and the docs). */
  pauses?: boolean
}

/** What a mod's module exports. Everything is optional; most mods only have hooks. */
export type ModModule = {
  hooks?: Record<string, HookHandler>
  /** Called once before the mod's first handler in a hook run. */
  init?: (ctx: HookContext) => void | Promise<void>
  /** Called once after the event's handlers have run, even when one threw. */
  cleanup?: (ctx: HookContext) => void | Promise<void>
  /** Functions other mods may call (they list this mod in dependsOn and reach it with ctx.use). */
  api?: unknown
}

export type ModDefinition = {
  /** The script, table and setting stem: `diet` -> scripts/diet.ts, diet_events, AGENTARIUM_DIET. */
  id: string
  /** The helper's name as people know it (`cache-buster`); the id when they are the same. */
  name: string
  summary: string
  version: string
  settings: readonly SettingSpec[]
  /** The setting that switches every handler off when it is `off` (default AGENTARIUM_<ID>, when declared;
   *  null when the mod's handlers decide for themselves). An off mod's code isn't even loaded. */
  switch: string | null
  dependsOn: readonly string[]
  /** Tables the mod writes. */
  tables: readonly string[]
  hooks: readonly Subscription[]
  load: () => Promise<ModModule>
}
