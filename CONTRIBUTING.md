# Contributing to agentarium

Thanks for helping. This guide covers the language policy, how the parts fit, and how to add a hook, a mod or a whole platform. The house rules for writing (UK English, no Oxford comma, no dashes as punctuation, plain words) are in [`.github/copilot-instructions.md`](.github/copilot-instructions.md), and `npm run lint` checks most of them.

## Build and test

Everything but the type-check runs on Node.js 22.18 or newer alone:

```bash
npm test                          # node:test: the engine, every helper, the adapters, the launcher
npm run lint                      # house rules, settings, skill frontmatter, the mod catalogue
npm run build                     # every file compiles; the hook files match the catalogue
npm install && npm run typecheck  # tsc, strict
npm run check                     # all four
claude plugin test .              # the band and the pane (Claude Code mods)
```

There is nothing to build before agentarium runs. Node.js compiles each TypeScript file by stripping its types, and `scripts/launch.mjs` keeps the result in `~/.agentarium/cache/js` until the file changes. `node scripts/build.ts --out dist` writes the whole tree as plain JavaScript if you want to read or vendor it.

## Which language

| Language | Where | Why |
|---|---|---|
| **TypeScript** | Everything that decides anything: hooks, mods, the engine and services, adapters, the command line, the band and pane (TSX), tests | One language for the shared engine on every platform, checked by a strict `tsc`. Only syntax Node.js can strip: no enums, namespaces or parameter properties (`erasableSyntaxOnly`). |
| **JavaScript** | `scripts/launch.mjs`, `vscode/extension.js` | The launcher is what makes TypeScript cheap to load, so it can't be TypeScript. VS Code loads its extension with its own Electron build of Node.js, which can't be counted on to strip types. Both are small and only load or draw. |
| **sh** | `scripts/run.sh`, `install.sh` | Claude Code runs hooks through a shell. `run.sh` finds a Node.js 22.18+ and starts the launcher; `install.sh` downloads and runs `agentarium setup`. No decisions live in either. |
| **PowerShell** | `install.ps1`, the Windows commands in the generated hook files | The Windows twin of the two shell scripts, with the same rule. |
| **Python** | none | Nothing agentarium runs needs it. Python is fine for specialist work with a clear gain (data analysis, a machine-learning model, a library with no Node.js equivalent), kept in its own folder, documented, and never on a hook's path or required to use agentarium. The lint refuses `.py` files until such a case is agreed in an issue. |
| **JSON** | manifests, the hook files (generated), `data/` | Configuration only. |
| **Markdown** | skills, docs | |

A shell script that grows an `if` about behaviour (rather than about finding Node.js) belongs in TypeScript.

## How the parts fit

```text
platform hook  ->  scripts/run.sh  ->  scripts/launch.mjs  ->  scripts/controller.ts <event> <platform>
                                                                  |
         agentarium/adapters  <-  agentarium/core/dispatch.ts  ->  mods subscribed to the event (scripts/mods.ts)
         (translate in, render out)   one HookInput, one output          |
                                                                  agentarium/engine + agentarium/services
```

- **`agentarium/core/`** is the runtime: the shared types (`HookEvent`, `HookInput`, `HookContext`, `Decision`, `ModDefinition`), the dispatcher, mod validation and settings. It knows no platform.
- **`agentarium/adapters/`** translate. Each adapter names its platform's events, reads its payloads into the shared shape and writes decisions back in its output format. No scoring, no policy.
- **`scripts/mods.ts`** is the catalogue: every helper that answers a hook, its settings, dependencies, tables and the events it subscribes to on each platform. The hook files are generated from it.
- **`scripts/<id>.ts`** is a mod's code: its handlers as `export const hooks`, and its command-line commands.
- **`agentarium/engine/`** and **`agentarium/services/`** hold the logic every mod shares. A rule two mods need lives there, never in both.
- **`scripts/statusline.ts`** is installed as one file outside the plugin, which `scripts/bundle.ts` builds from it and the agentarium modules it imports. Those modules import only each other and Node built-ins, and export declarations or a list (no `export default`, `export ... from` or `export let`). `npm test` builds the status line and fails on anything the bundler can't inline.

[Architecture](docs/architecture.md) has the detail and the diagrams.

## Add a hook to an existing mod

A hook is one handler subscribed to one event. Say diet should also record something at session end:

1. Write the handler in `scripts/diet.ts` and add it to `hooks`:

   ```ts
   const tally: HookHandler = (input, ctx) => {
     if (ctx.setting('AGENTARIUM_DIET') === 'off') return
     ctx.log.debug(`session ${input.sessionId} ended`)
   }

   export const hooks = { guard, measure, tally }
   ```

2. Subscribe it in `scripts/mods.ts`, on the platforms that have the event:

   ```ts
   { event: 'session_end', run: 'tally', platforms: ['claude-code', 'copilot'], order: 70 },
   ```

3. Run `node scripts/build.ts hooks`. If the event had no entry on a platform before, the hook file gains one; otherwise nothing changes, because the controller already runs that event.

A handler gets the event already translated (`input.tool`, `input.prompt`, `input.transcript`, `input.sessionId`, and `input.payload` for anything else) and returns nothing (allow), a decision, or a list of them. It never prints and never exits.

| Decision | What happens |
|---|---|
| `{ action: 'warn', message }` | A notice for the user (Copilot CLI shows none) |
| `{ action: 'context', message }` | A note the model reads with the prompt |
| `{ action: 'ask', message }` | Confirm the tool call first (where a platform can't ask, it refuses and tells the agent to ask) |
| `{ action: 'deny', message }` | Refuse the tool call, with the reason the model acts on |
| `{ action: 'block', message }` | Pause the prompt (send it again to go ahead, by convention) |
| `{ action: 'interrupt', message }` | End the agent's turn |
| `{ action: 'replace', output }` | After a tool call: what the model reads instead of its output |
| `{ action: 'terminal', message }` | A desktop or terminal notification |

When several mods answer one event, the strongest decision wins (interrupt, block, deny, ask), notices are joined into one message and notes into one block. On a prompt, the first pause decides alone and later mods don't run.

## Add a mod

A mod is one helper: an id, its settings, the tables it writes, the events it answers and its code. This one suggests `npm ci` when the agent runs `npm install` beside a lockfile.

**1. The code, `scripts/lockstep.ts`.** A doc comment first (what it's for, its usage, its settings), then the handlers:

```ts
#!/usr/bin/env node
/**
 * agentarium / lockstep: suggest `npm ci` when the agent runs `npm install` in a project with a lockfile.
 *
 *   lockstep.ts [source]      pre-tool hook (stdin: the hook payload)
 *
 * Env: AGENTARIUM_LOCKSTEP  warn (default) | off
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { HookHandler } from '../agentarium/core/index.ts'
import { isMain } from '../agentarium/util.ts'
import { hook } from './mods.ts'

/** Pre-tool: `npm install` beside a package-lock.json rewrites the lockfile; `npm ci` installs what it pins. */
const guard: HookHandler = (input, ctx) => {
  if (ctx.setting('AGENTARIUM_LOCKSTEP') === 'off') return
  if (!/^\s*npm (i|install)\s*$/.test(input.tool?.command ?? '')) return
  if (!existsSync(join(input.cwd ?? '.', 'package-lock.json'))) return
  ctx.record('lockstep_events', { action: 'warned' })
  return { action: 'warn', message: 'lockstep: this project has a package-lock.json, so `npm ci` installs exactly what it pins.' }
}

export const hooks = { guard }

export async function main(args: string[]): Promise<number> {
  return hook('lockstep', 'guard', args[0] ?? 'claude-code', { hooks })
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
```

`main` lets the script run as a hook on its own (`lockstep.ts claude-code`), which the tests use; the controller imports `hooks` directly.

**2. Declare it in `scripts/mods.ts`:**

```ts
defineMod({
  id: 'lockstep', summary: 'suggests npm ci where a lockfile pins the install',
  settings: [{ env: 'AGENTARIUM_LOCKSTEP', about: 'warn or off', default: 'warn', values: ['warn', 'off'] }],
  tables: ['lockstep_events'],
  hooks: [{ event: 'tool_call', run: 'guard', platforms: ['claude-code', 'copilot', 'vscode'], kinds: ['shell'], order: 70 }],
  load: () => import('./lockstep.ts'),
}),
```

`kinds` filters by the normalised tool kind, so the same subscription means `Bash` on Claude Code and `bash` or `run_in_terminal` on Copilot. A setting named `AGENTARIUM_<ID>` with an `off` value is the mod's switch: when it is `off`, the controller doesn't even load the code.

**3. Its table** goes in `TABLES` in `agentarium/engine/events.ts` (`lockstep_events: 'session_id TEXT, source TEXT, action TEXT'`). `ctx.record` fills in the session and the platform.

**4. Finish:** `node scripts/build.ts hooks` (nothing changes here: `tool_call` already runs the controller), document the setting in [docs/configuration.md](docs/configuration.md) and the helper in [docs/reference.md](docs/reference.md) and [docs/skills-tools-and-hooks.md](docs/skills-tools-and-hooks.md), add it to the README, and add tests (`tests/helpers.ts` has `useTemp`, `withEnv`, `runScript` and `subscribed`). `npm run lint` tells you what's missing.

### What a mod may use

- **`ctx.setting(env)`** reads one of the mod's declared settings, validated: a typo falls back to the default, and `agentarium doctor` names it. A number read with `PolicyEngine.threshold()` is declared with the same bounds (`num(env, about, default, min, max)` in `scripts/mods.ts`), or doctor passes a value the helper ignores; `npm run lint` checks.
- **`input.transcript`** can name a file Claude Code hasn't written yet: it writes the transcript in the background, so a new session's first hooks often come before the file. Check `onDisk(input.transcript)` (`agentarium/engine/transcripts.ts`) before reading it. At PreToolUse the call about to run is often in it already, so don't count it against itself.
- **`ctx.record(table, fields)`** appends to the mod's event table. Never store prompt text, file contents or command text unless the user opted in.
- **`ctx.log`** writes errors and warnings to `<db>.err` and, with `AGENTARIUM_DEBUG=1`, everything to stderr. Never write to stdout: Claude Code reads a prompt hook's stdout as context.
- **`ctx.use(id)`** returns another mod's `api` export, if this mod lists it in `dependsOn`. haggle prices tasks with sommelier's scorer this way, and only loads it when a prompt needs a quote.
- **`init` and `cleanup`** exports run once around a hook run, `cleanup` even when a handler threw.

A handler that throws is logged and skipped; the other mods still run and the hook still exits 0. That is the controller's job, so a handler needs no `try` of its own unless it can do something useful with the error.

A handler has a time limit, per event (`STEP_LIMITS` in `agentarium/core/limits.ts`: 3 seconds on a tool call, 5 on a prompt). One still waiting at its limit is left behind and its decisions dropped, so save what matters before a network call, as till saves its keyword label before asking an LLM. A subscription that needs longer declares `limitMs`, and `timeout` (seconds) when the hook itself needs longer than the event's.

## Add a platform

1. **An adapter**, `agentarium/adapters/<platform>.ts`, extending `PlatformAdapter`:
   - `nativeEvents`: its own name for each shared event it has (`tool_call: 'preToolUse'`). Leave out what it doesn't have: no mod runs for a missing event, and nothing pretends it happened.
   - `capabilities`: each capability as `native`, `partial` or `none`, with a note. Mods ask `ctx.adapter.supports(...)` and a subscription's `requires` skips a handler where the platform can't.
   - the translation: `sessionId`, `toolCall` (its tool names onto the shared kinds), `toolOutput`, `sessionModel`.
   - the output: `denyTool`, `askTool`, `blockPrompt`, `notify`, `addContext`, `interrupt`, `replaceOutput`, `terminalNotice`. Return `null` for what the platform can't express; `PolicyEngine.enforce` falls back to the nearest thing it can, never to something stricter.
2. **Register it** in `agentarium/platform/registry.ts` (and any aliases).
3. **Its hook file**: add a generator beside `claudeHooks`, `copilotHooks` and `vscodeHooks` in `scripts/build.ts`, and list the platform in the subscriptions in `scripts/mods.ts` that should run there.
4. **Tests**: its payloads through `hookInput` (`tests/core.test.ts` has the pattern), its outputs through `render`, and a run of each generated command (`tests/hooks.test.ts`).
5. **Docs**: the event table in [Architecture](docs/architecture.md#the-controller-one-process-per-event), [Installation](docs/installation.md) for how to set it up, and the README. `node scripts/till.ts capabilities` prints what each adapter declares.

The engine, the services and every mod work on the new platform from the first run, within what it can do.

## Before you open a pull request

- `npm run check` passes, and `claude plugin test .` if you touched `hooks/`.
- The README and the docs say what changed, or the pull request says why nothing needed to.
- Don't bump the version: the version workflow commits the bump to your pull request ([Releasing](docs/architecture.md#releasing)).
