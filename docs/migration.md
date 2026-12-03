<p align="right"><a href="../README.md">← Back to README</a> · <a href="README.md">All docs</a></p>

# The TypeScript-first migration

agentarium was already TypeScript, with a shared engine and an adapter per platform. What it lacked was a shared way to *run* hooks: every helper read its own payload, found its own adapter, caught its own errors and printed its own output, and every hook registration started a Node.js process of its own. This page records what was there, what changed and why, and what to know when upgrading. The result is described in [Architecture](architecture.md) and the [contributing guide](../CONTRIBUTING.md).

## What was there

| | Before |
|---|---|
| **TypeScript** | The engine (`agentarium/engine`, 30 modules), five services, the platform layer and three adapters; 45 scripts in `scripts/`; the band and pane (TSX); 27 test files |
| **JavaScript** | `vscode/extension.js` (VS Code loads it with its own Node.js) |
| **Shell** | `scripts/run.sh` (finds Node.js), `install.sh` |
| **PowerShell** | `install.ps1`, and 16 inline Windows commands in the Copilot and VS Code hook files |
| **Python** | none |
| **Runtime dependencies** | none (Node.js built-ins, `node:sqlite`); `typescript` and `@types/node` for development |
| **Hook registrations** | Claude Code 31 over 9 events, Copilot CLI 10 over 4, VS Code 6 over 5, each its own process; only prompts went through one process (the controller) |
| **Claude Code mods** | one hooks module, `hooks/band.tsx`, which also registers the pane |

### What we found

1. **The hook runtime was written 21 times.** Each hooked script read stdin, picked its adapter, checked its switch, caught and logged its errors and printed the platform's JSON itself.
2. **A process per registration.** A Bash call in Claude Code started five Node.js processes (diet, groundhog and haggle before it; diet and colander after). Node.js starts its type stripper in every process, about 80 ms before any work: a hook took 145 ms, of which the guard's own work was a few.
3. **Three hook files kept by hand**, with the same command repeated as a shell line and a PowerShell one-liner, and nothing checking they agreed with the code.
4. **Coupling between scripts.** Twelve scripts imported `findTranscript` from `coach.ts`; haggle imported sommelier (1,600 lines) for its scorer, so every tool call loaded the router.
5. **The same transcript parsed again and again**: groundhog, cache-buster, too-many-cooks and haggle each read the tail of the same file on one tool call.
6. **Settings unchecked.** A typo (`AGENTARIUM_DIET=blok`, `AGENTARIUM_DEIT=off`) fell back to the default without a word.
7. **Small things:** the adapters' "note for the model" was always shaped for the prompt event; skill descriptions used spaced hyphens as dashes; hold-up was missing from the dashboard's list; a test treated the current version as the next one.

## What changed

- **A shared runtime, `agentarium/core/`.** Platform-free types for a hook event, its input, its context and its decisions; a dispatcher; mod definitions with settings, dependencies, lifecycle (`init`, `cleanup`) and a documented way to reach another mod (`ctx.use`); settings validation; one logger that never writes to stdout.
- **Every hooked helper is a mod**, declared in `scripts/mods.ts`. Its script exports its handlers as `hooks`; the handler takes a translated `HookInput` and returns decisions. The adapter turns those into the platform's output, falling back to the nearest thing it can express.
- **One process per event.** The controller runs every mod an event needs and merges their decisions. Claude Code's hook file went from 31 registrations to 11; a Bash call starts two processes instead of five. The hook files are generated from the catalogue and checked in CI.
- **Compiled once, reused.** `scripts/launch.mjs` keeps each file's compiled JavaScript (Node's own compiler) until the file changes: a hook process starts in about 60 ms instead of 145.
- **Consolidated:** `findTranscript` and `recentTranscripts` moved to `agentarium/engine/transcripts.ts`; transcript parses are kept for the run; haggle reaches sommelier's scorer through its mod API, only when a prompt needs a quote; kettle's terminal notification is built by the Claude Code adapter.
- **Checked:** `npm run lint` (house rules, declared and documented settings, skill frontmatter, the catalogue), `npm run build` (every file compiles, the hook files match), `agentarium mods check` and `agentarium doctor` (settings in effect).
- **Measured:** each run's step times by platform and event, in `agentarium doctor` and the dashboard's Hook overhead panel.

### Each hooked helper

| Helper | Events (Claude Code / Copilot CLI / VS Code) | Now |
|---|---|---|
| till | prompt, tool result, turn end, session end | handlers `prompt`, `tool`, `finalize` |
| budget, premium, hold-up, ballast, parrot | prompt | one `prompt` handler each, returning a decision |
| sommelier | session start, prompt, session end | `ensure`, `prompt`, `learn`; exposes `score` as its API |
| haggle | prompt, tool call, turn end, session end | `prompt`, `guard`, `settle`, `close`; depends on sommelier |
| doggybag | session start, prompt, compaction, turn end, session end | `start`, `prompt`, `arm`, `compact`, `end` |
| blinkers | prompt, tool call (edits) | `prompt`, `guard` |
| diet | tool call (reads, shell), tool result | `guard`, `measure` |
| groundhog, cache-buster, too-many-cooks | tool call | `guard`; too-many-cooks also `record` at subagent end |
| colander | tool result (shell) | `strain`, returning a `replace` decision; needs output interception |
| kettle | notification | `notify`, returning a terminal notification |
| bang-for-buck, sherlock, waistline | turn end, session end, session start | `record`, `log`, `nudge` |
| status line | turn end, session start | still its own process (`--message`, `--sync`): it has no mod handlers |

Every script still runs its own hook on its own (`diet.ts claude-code`, `till.ts finalize copilot`), now through the same runtime, so hook commands copied into your own settings keep working.

## What stayed where it was, and why

| Component | Language | Why it stays |
|---|---|---|
| `scripts/run.sh`, `install.sh` | sh | Claude Code runs hooks through a shell, and the installer has to run before Node.js exists. Both only find or fetch Node.js and hand over; no decisions. |
| `install.ps1`, the Windows hook commands | PowerShell | The same two jobs on Windows. The hook commands are generated now. |
| `scripts/launch.mjs` | JavaScript | It is what loads the TypeScript cheaply, so it can't be TypeScript. |
| `vscode/extension.js` | JavaScript | VS Code loads it with its own Electron build of Node.js, which can't be counted on to strip types. It only draws. |
| `scripts/statusline.ts` | TypeScript | Installed as one file outside the plugin: `--install` builds it with the engine modules it imports (`scripts/bundle.ts`). It runs in a process of its own. |
| `dashboard/index.html` | HTML and browser JavaScript | It runs in the browser, served by `dashboard.ts`. |
| The engine and services | TypeScript, where they were | Moving them under `agentarium/core/` would have changed every import for no gain; `core/` holds only the new runtime. |

**Considered and not taken:** a bundler (tsup or esbuild) for the compiled output. Node's own compiler, cached, gives the start-up saving with no dependency and keeps every file's path, so `import.meta.dirname`, the data files and stack traces stay exactly as in the source. Python: nothing in agentarium benefits from it today.

## Upgrading

Nothing to do: a plugin update or `agentarium update` brings the new hook files, and your database, settings and profiles are untouched. Worth knowing:

- **VS Code workspaces** set up with `agentarium vscode` before this version keep working on the old commands. Run `agentarium vscode` again to get one process per event.
- **Timeouts.** One process now does what several did side by side, so the controller gets 60 seconds at turn end and session end (it takes well under a second; the room is for the optional AI classifier).
- **`controller_events`** gains an `event` column the first time a hook writes to it; older rows count as prompts.
- **For contributors:** never edit a hook file by hand (`node scripts/build.ts hooks`); scripts' `main` functions are `async`; `PlatformAdapter.addContext` and `PolicyEngine.enforce` take the event; `haggle.quote` takes the scorer; `findTranscript` lives in `agentarium/engine/transcripts.ts` (still exported from `coach.ts`).

---

<p align="center"><a href="architecture.md">← Architecture</a> · <a href="README.md">All docs</a></p>
