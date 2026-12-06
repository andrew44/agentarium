<p align="right"><a href="../README.md">← Back to README</a> · <a href="README.md">All docs</a></p>

# Architecture (for contributors)

Everything agentarium decides is written **once**, in a shared engine. Claude Code, Copilot CLI and Copilot in VS Code each have a small **adapter** that turns that assistant's hook messages into one common format, says what the assistant can and can't do, and writes decisions back in the assistant's own output format. A **controller** runs every helper (a **mod**) subscribed to an event in one process. The engine never assumes a feature exists: it asks the adapter first, then does the best it can with what's there. How to add a hook, a mod or a platform is in the [contributing guide](../CONTRIBUTING.md).

```mermaid
flowchart LR
    CC["Claude Code hooks<br/>+ transcript"] --> A1["Claude Code adapter"]
    GH["Copilot hooks<br/>(prompts, tool calls)"] --> A2["Copilot adapter"]
    A1 --> CAP{"Capability<br/>registry"}
    A2 --> CAP
    CAP --> E["Shared engine<br/>classifier + LLM step"]
    E --> DB[("till.db<br/>one row per session id")]
```

- **Shared engine** (`agentarium/engine/`): the scoring rules, the optional AI-model check, and the database. Both assistants go through exactly the same code.
- **Adapters** (`agentarium/adapters/`): translation only, no scoring. Each one lists its capabilities (transcript, token counts, tool events, billing and so on) as `native`, `partial` or `none`.
- **If something is missing**, the engine copes: no transcript means it uses the prompt and tool events it stored; an unknown assistant, or an adapter that fails to load, still gets its prompts logged by session id, and the other assistant is unaffected.
- **Billing stays separate**: Claude Code tokens are priced (`engine/pricing.ts`); Copilot premium requests are never turned into tokens or money.
- **VS Code is a third adapter** (`adapters/vscode.ts`), built on the Copilot one: Claude Code's hook names and output shapes, Copilot's tools and bill. Scripts that need a Claude Code transcript ask `premiumBilled(source)` in the registry rather than checking for `copilot` by name, so Copilot CLI and VS Code are treated alike. The GitHub Copilot app is built on Copilot CLI and runs the same plugin hooks, so it has no adapter of its own: `copilot-app` is an alias for `copilot` in the registry.
- **Value helpers read behaviour, not totals**: `engine/trace.ts` turns a transcript into steps (each tool call with its input and result) and turns (each request with its usage and cost). bang-for-buck, sherlock, groundhog, haggle and taste-test all work on that, so a new transcript format means one new parser, not seven.
- **Guards share the engine too**: diet's rules (`engine/diet.ts`) and budget's limits (`engine/budget.ts`) are written once; each adapter says how to deny a tool call, block a prompt or show a notice on its platform (or that it can't).
- **So does a result rewrite**: colander's rules (`engine/colander.ts`) decide what to keep of a command's output; each adapter reads the output (`toolOutput`) and says how to hand back a replacement (`replaceOutput`: `updatedToolOutput` on Claude Code, `modifiedResult` on Copilot CLI, `null` on VS Code, which can't). Only the adapter knows how much of a result its platform passes on (`shellResultLimit`), so savings are never counted past it.

## The controller: one process per event

Every entry in every hook file runs one command: `controller.ts <event> <platform>`, through `scripts/run.sh` and the launcher. The controller (`agentarium/core/dispatch.ts`):

1. reads the payload once and translates it once, through the platform's adapter, into a `HookInput`: the session, the tool call normalised (`kind`, `path`, `command`), the prompt, the transcript and the raw payload;
2. asks the catalogue (`scripts/mods.ts`) which mods subscribe to that event on that platform, in order, skipping one that is switched off (its code isn't even loaded), needs a capability the platform lacks, or doesn't match the call (`kinds: ['shell']`, `match: 'Agent|Task'`);
3. runs each handler in turn, in this one process, each with a `HookContext` (the adapter, the database, a logger, its own validated settings, the event tables, and other mods' `api` through `ctx.use`), and stops waiting for one at its time limit (`agentarium/core/limits.ts`), so the platform's hook timeout never takes every decision with it;
4. renders every decision as one output in the platform's shape (`agentarium/core/hook.ts`): the strongest control decision wins (interrupt, block, deny, ask), notices are joined into one message and notes for the model into one block, and only the first rewrite of a tool result counts. On a prompt the first pause decides alone and later mods don't run;
5. records each step's time in `controller_events`, by platform and event, and whether it timed out, for `agentarium doctor` and the dashboard.

A handler that throws is logged and skipped; the rest still run and the hook still exits 0. A handler still waiting at its limit (3 seconds on a tool call, 5 on a prompt, 20 at turn end) is left behind with its decisions dropped, and the controller exits once it has answered; once the hook timeout is 2 seconds away, the handlers not yet started are skipped. Several guards reading the same transcript tail parse it once (`trace.parse` keeps it for the run).

| Event | Claude Code | Copilot CLI | VS Code |
|---|---|---|---|
| `session_start` | `SessionStart` | `sessionStart` | `SessionStart` |
| `prompt` | `UserPromptSubmit` | `userPromptSubmitted` | `UserPromptSubmit` |
| `tool_call` | `PreToolUse` | `preToolUse` | `PreToolUse` |
| `tool_result` | `PostToolUse` | `postToolUse` | `PostToolUse` |
| `subagent_end` | `SubagentStop` | none | `SubagentStop` |
| `compact` | `PreCompact` | none | `PreCompact` |
| `notification` | `Notification` | none | none |
| `turn_end` | `Stop` | none | `Stop` |
| `session_end` | `SessionEnd` | `sessionEnd` | none |

An event a platform doesn't have is never simulated: the mods that want it simply don't run there. `node scripts/controller.ts explain <platform>` prints what runs on each event, in order.

## Mods

Each helper that answers a hook is a mod, declared once in `scripts/mods.ts` (`agentarium/core/types.ts` `ModDefinition`): its id (the script, table and setting stem), name, summary, version, the settings it reads (with their values or bounds and defaults), the mods it depends on, the tables it writes, and its subscriptions: event, handler, platforms, filters and order. Its code is `scripts/<id>.ts`, which exports its handlers as `hooks` and, optionally, an `api` for other mods and `init` and `cleanup` for a hook run.

- **The hook files are generated** from the catalogue (`node scripts/build.ts hooks`): one controller entry per event per platform, with a Claude Code matcher only where every mod on the event has one. CI and the tests fail when a file is out of date. `statusline.ts` is the one helper that runs in a process of its own (`process: '--message'`): it has no mod handlers.
- **Mods don't import each other's hook code.** A mod that needs another's functions lists it in `dependsOn` and calls `ctx.use(id)`; haggle reaches sommelier's scorer that way, so a tool call doesn't load sommelier.
- **Settings are declared and checked.** `agentarium doctor` and `agentarium mods check` name a value a setting doesn't take and a name nothing reads, with the one it probably meant.
- **`agentarium mods`** lists every mod with its events and platforms.

## The launcher

`scripts/run.sh` finds a Node.js 22.18+ and starts `scripts/launch.mjs`, which compiles each TypeScript file once with Node's own compiler (`module.stripTypeScriptTypes`, the same transform `node file.ts` applies) and keeps the JavaScript in `~/.agentarium/cache/js`, keyed by the file's path, size, modification time and the Node.js version. Later runs load the cached JavaScript and never start the type stripper, which alone costs 60 to 80 ms a process. A changed file is a new key, so nothing goes stale; copies nobody has rewritten for a fortnight are pruned. If anything about the cache fails, the script runs exactly as `node script.ts` would. `AGENTARIUM_COMPILE_CACHE=off` turns it off. run.sh trusts the Node.js it cached in `~/.agentarium/node`, so if that path has since become an older Node.js, the launcher runs nothing, exits 0 (a hook never fails), says why on stderr and forgets the path. The next run looks again. The launcher is plain JavaScript because it is what loads the TypeScript.

## The intelligence engine

Above the engine modules sit five shared services (`agentarium/services/`). Every helper is built from them, so no feature has a Claude version and a Copilot version:

```mermaid
flowchart LR
    CC["Claude Code<br/>UserPromptSubmit · PreToolUse · Stop · SessionEnd<br/>+ transcript"] --> A1["Claude Code adapter"]
    GH["Copilot CLI<br/>userPromptSubmitted · preToolUse · postToolUse · sessionEnd"] --> A2["Copilot adapter"]
    A1 -->|"lifecycle()"| T["TelemetryEngine<br/>one shared event format"]
    A2 -->|"lifecycle()"| T
    T --> O["OutcomeEngine<br/>status from tests, commits,<br/>reverts, refusals"]
    T --> C["CostEngine<br/>prices, providers,<br/>workloads, projections"]
    O --> I["InsightsEngine<br/>dead work, scope, arbitrage,<br/>attribution, forensics, loops"]
    C --> I
    I --> P["PolicyEngine<br/>budgets, thresholds,<br/>enforcement per platform"]
    P -->|"ask · deny · warn"| A1
    P -->|"deny (no ask)"| A2
```

| Stage | Service | What it owns |
|---|---|---|
| **Observe** | `TelemetryEngine` (`services/telemetry.ts`) | The shared event (`session_start`, `prompt`, `tool_call`, `tool_result`, `turn_end`, `session_end`) with project, developer, tool kind, what a command was for, file path and success; per-session cost by agent / subagent and by model, with provider, latency and API errors. Never prompt text, file contents or command text. |
| **Understand** | `CostEngine` (`services/cost.ts`) | Model prices, display currency, which provider served a model, the offering catalogue (`data/providers.json` + `~/.agentarium/providers.json`), workload costs with or without cached-token prices, and team projections. |
| | `InsightsEngine` (`services/insights.ts`) | Waste and recommendations: dead work, scope creep, provider arbitrage, attribution, plus forensics (sherlock) and loops (groundhog). |
| **Optimise** | `PolicyEngine` (`services/policy.ts`) | Modes and thresholds from settings, budgets, and turning a decision (`allow`, `warn`, `context`, `ask`, `deny`, `block`, `interrupt`) into the platform's hook output. A platform that can't express an action falls back to the nearest one it can; a missing feature never makes a guard stricter. `activity()` reads every guard's event table back: what each one stopped, flagged and saved (the dashboard's "What agentarium did"). |
| **Prove** | `OutcomeEngine` (`services/outcome.ts`) | Task status and quality from observable signals: test, lint and build results, commits, PRs, commits reaching the main branch, reverts, refusals, interruptions, and hand marks. Token counts are never treated as evidence of success. |

`services/value.ts` runs all five over one session and writes the enriched ledger row (bang-for-buck calls it at every turn end). Adapters gained three translation methods for this: `lifecycle()` (the platform's event name → the shared one), `toolOk()` (did a finished call succeed) and `askTool()` (a confirm prompt, where the platform has one).

**Outcomes are measured, not inferred.** A Claude Code transcript and Copilot's hook events are each turned into one neutral list of activity (edits, checks with pass/fail, commits, PRs, reverts, deletions, refusals), and `OutcomeEngine.status()` judges both with the same rules. Work with no signal either way is `unverified`, not a success and not waste.

Everything is TypeScript, compiled by Node.js itself (22.18+ strips the types) and cached by the launcher; SQLite comes from Node's built-in `node:sqlite`. There are no runtime packages at all: TypeScript and `@types/node` are dev dependencies, used only to type-check (`npm run typecheck`). `npm run build` compiles every file the way the launcher does and checks the hook files; `node scripts/build.ts --out dist` writes the tree as plain JavaScript.

The older tools (status line, sommelier, doggybag, coach) are still standalone scripts. The status line is installed as one file, `~/.agentarium/statusline.mts`, so it keeps working when the plugin moves or updates: `--install` builds it from `statusline.ts` and the engine modules it imports (`scripts/bundle.ts` puts each module in a scope of its own inside the file), and the plugin's `statusline.ts --sync` SessionStart hook rebuilds it after each plugin update. The engine's currency, prices, allowance calendar and Copilot multipliers are the status line's too, with no copies to keep in step. agentarium's [mod](https://code.claude.com/docs/en/plugins/mods/interface) draws the status line's numbers (`statusline.ts --json`) as its row in the band, the strip above the prompt box, in the desktop app and VS Code, where there is no status line (`hooks/band.tsx`). Its pane (`hooks/pane.tsx`) draws the same numbers beside the transcript, in tabs, with the advice in full. Copilot runs no mods, so its numbers are drawn elsewhere from `statusline.ts --copilot --json`: a VS Code extension (`vscode/extension.js`) puts it in the status bar, and the dashboard server's `/copilot` page (`dashboard/copilot.html`) is a small window for the Copilot app. The extension is plain JavaScript because VS Code loads it with its own Electron build of Node.js, which can't be counted on to strip types; it only draws. Once doggybag packs a note, the mod offers `/clear` as the prompt box's dim suggestion, Tab to take (`hooks/doggybag.ts`): `doggybag.ts` writes what to offer into the note's metadata, and the mod only watches that one file. A plugin has one hooks module, so `band.tsx` is it and calls the pane's `registerPane` and `startPane` and doggybag's `startDoggybag` and `turnEnded`; `hooks/lens.ts` holds the helpers the band and the pane draw with (the cache timer, the budget's words, the pictures), and `hooks/run.ts` runs agentarium's scripts for the band and doggybag. Their tests (`tests/band.test.tsx`, `tests/pane.test.tsx`, `tests/doggybag.test.tsx`) run with `claude plugin test .`.

## Handy commands

```bash
node scripts/till.ts capabilities          # what each assistant supports
node scripts/controller.ts explain copilot # what runs on each event, in order
node scripts/mods.ts check                 # the catalogue and the settings in effect
npm test                                   # run the tests (node:test; no installs needed)
npm run lint                               # the house rules, settings and the catalogue
npm run build                              # every file compiles; the hook files match the catalogue
node scripts/build.ts hooks                # regenerate the hook files after changing scripts/mods.ts
node scripts/build.ts assets               # redraw docs/assets/statusline.svg from the status line
npm install && npm run typecheck           # type-check with TypeScript (the only dev dependencies)
node scripts/update_prices.ts              # refresh data/model-prices.json
```

Tests run on every push and pull request against Node.js 22.18 (the oldest supported) and 24 on Linux and macOS, after the lint and the build; a hook is also run from the plain JavaScript tree and must answer as the TypeScript does. Every push is type-checked with `tsc` (`.github/workflows/tests.yml`).

## What's in the repo

```text
agentarium/
├── .claude-plugin/
│   ├── plugin.json                 Claude Code manifest (author, licence, keywords, network hosts)
│   ├── marketplace.json            lets the repo be added as a marketplace
│   └── icon.png                    the plugin's icon
├── hooks/hooks.json                Claude Code hooks (generated from scripts/mods.ts), and the mod's hooks module (band.tsx)
├── hooks/band.tsx                  the mod: agentarium's row in the band above the prompt box (desktop app, VS Code)
├── hooks/pane.tsx                  the pane: the numbers and advice beside the transcript, in tabs (part of the mod)
├── hooks/lens.ts                   what the band and the pane share: the cache timer, budget words, pictures
├── hooks/doggybag.ts               offers /clear in the prompt box once doggybag packs a note (part of the mod)
├── hooks/run.ts                    how the mod runs agentarium's scripts (run.sh, Git Bash on Windows)
├── plugin.json                     Copilot CLI manifest
├── copilot-hooks.json              Copilot CLI hooks (generated)
├── vscode-hooks.json               VS Code agent hooks (generated; `agentarium vscode` writes them into a workspace)
├── vscode/                         Copilot's numbers in VS Code's status bar: a small extension (plain JavaScript,
│                                   as VS Code loads it) that draws `statusline.ts --copilot --json`;
│                                   `agentarium vscode --status-bar` packs it as a .vsix and installs it
├── skills/
│   ├── coach/SKILL.md              prompt and cache review skill
│   ├── spend-report/SKILL.md       weekly spend report skill
│   ├── dashboard/SKILL.md          opens the dashboard (/agentarium:dashboard)
│   ├── statusline/SKILL.md         installs / removes the status line, band on/off (/agentarium:statusline)
│   ├── bang-for-buck/ haggle/ sherlock/ waistline/ taste-test/ spring-clean/ groundhog/
│   │                               value, waste and quality skills (each a SKILL.md over its script)
│   ├── split-the-bill/ bazaar/ blinkers/ crystal-ball/ deadwood/
│   │                               intelligence-engine skills
│   ├── pack-light/ ballast/ waffle/ overhead, context-carry and output skills
│   ├── cold-snap/ parrot/ all-you-can-eat/
│   │                               cache-miss, repeated-instruction and plan-fit skills
│   ├── cache-buster/ too-many-cooks/ receipt/ dry-run/
│   │                               prefix-edit, subagent, branch-cost and install-cost skills
│   └── rate-my-prompt/ judge/      prompt score out of 10 (judge is its alias)
├── agentarium/
│   ├── core/                       the hook and mod runtime, platform-free: types.ts (HookEvent, HookInput,
│   │                               HookContext, Decision, ModDefinition), hook.ts (payload in, output out),
│   │                               dispatch.ts (one process per event), limits.ts (how long a step may take),
│   │                               mod.ts (validation, order, steps), settings.ts (declared settings,
│   │                               checked), log.ts (never stdout)
│   ├── engine/                     shared logic: classifier.ts, llm.ts, store.ts, session.ts, evidence.ts,
│   │                               pricing.ts, currency.ts, diet.ts, colander.ts (what to keep of a
│   │                               command's output), budget.ts, events.ts, backup.ts (a copy of the
│   │                               database before a new version first opens it), and for the
│   │                               value helpers: trace.ts (what the agent did, from a transcript),
│   │                               outcomes.ts, ledger.ts, forensics.ts, loops.ts, contract.ts,
│   │                               ballast.ts (task switches, carry cost), verbosity.ts (output split),
│   │                               promptscore.ts (a prompt scored out of 10),
│   │                               coldcache.ts (cache rebuilds and causes), parrot.ts (repeated phrases),
│   │                               lessons.ts (the why and the how added to each notice),
│   │                               transcripts.ts (finding a Claude Code transcript),
│   │                               premium.ts (Copilot premium requests per prompt, by model),
│   │                               prefix.ts (the files at the start of every request, and a rebuild's price),
│   │                               holdup.ts (what a big prompt is: a log, data, a blob, a diff, code, a document or other text; and a prompt too broad to start on)
│   ├── services/                   the intelligence engine: cost.ts, telemetry.ts, outcome.ts, policy.ts,
│   │                               insights.ts, value.ts (all five over one session), index.ts
│   ├── platform/                   common adapter interface + capability registry
│   ├── adapters/                   claude_code.ts, copilot.ts, vscode.ts (translation only)
│   ├── config.ts                   shared settings
│   └── util.ts                     shared helpers
├── install.sh / install.ps1        one-line installers (download, then run scripts/cli.ts setup)
├── scripts/
│   ├── cli.ts                      the `agentarium` command: setup, update, uninstall, dashboard, report, vscode
│   ├── run.sh                      finds Node.js 22.18+ on any OS, then starts launch.mjs (every hook and skill)
│   ├── launch.mjs                  runs a script with each file's compiled JavaScript cached (the one JS file here)
│   ├── controller.ts               the hook command for every event: runs the mods subscribed to it, one output
│   ├── mods.ts                     the mod catalogue: every hooked helper, its settings and subscriptions
│   ├── build.ts                    compile check, the hook files from the catalogue, the status line picture
│   ├── bundle.ts                   one file from a script and the agentarium modules it imports (the installed status line)
│   ├── lint.ts                     the house rules, settings, skill frontmatter and the catalogue, checked
│   ├── till.ts                     the OPEX/CAPEX recorder (calls the engine)
│   ├── sommelier.ts                model router: complexity tiers; hook (subagent) or local proxy
│   ├── doggybag.ts                 packs a resume note into <project>/.doggybag before the cache expires or compaction
│   ├── diet.ts                     stops tool calls that would flood the context; learns output sizes post-tool
│   ├── colander.ts                 strains test, build and install output before the model reads it (post-tool hook);
│   │                               keeps the full output in ~/.agentarium/colander/ for a day; strain, report
│   ├── budget.ts                   daily / per-session spending limits
│   ├── holdup.ts                   pauses a prompt that pastes in a huge log, document or file, or asks for the whole repo (run by the controller)
│   ├── premium.ts                  Copilot's premium-request allowance guard (run by the controller)
│   ├── report.ts                   spend report (used by the spend-report skill)
│   ├── coach.ts                    transcript analyser used by the coach skill
│   ├── statusline.ts               the status line for Claude Code and Copilot CLI (terminal); --json feeds the band,
│   │                               --copilot --json Copilot's numbers (VS Code's status bar, the Copilot window)
│   ├── dashboard.ts                local web server over the till database (--background): spend, OPEX / CAPEX
│   │                               and what agentarium did; /copilot is the small window for the Copilot app
│   │                               (`agentarium copilot --window`)
│   ├── bangforbuck.ts              cost per outcome; writes the ledger at each turn end
│   ├── haggle.ts                   task quotes and contracts (prompt, guard, settle, close hooks)
│   ├── sherlock.ts                 agent forensics: costed waste in a session
│   ├── waistline.ts                cost regression between periods or against a baseline (--ci)
│   ├── tastetest.ts                two runs of a task: cost vs quality, quality-adjusted saving
│   ├── springclean.ts              context hygiene audit of instruction files
│   ├── groundhog.ts                loop breaker (pre-tool hook) and session replay
│   ├── splitthebill.ts             cost attribution by project, developer, agent, category, model, provider, status
│   ├── bazaar.ts                   provider arbitrage: your workload priced across the market
│   ├── blinkers.ts                 scope guard (prompt + pre-edit hooks), session check, branch diff
│   ├── crystalball.ts              spend simulator for a team scenario
│   ├── deadwood.ts                 monthly report of spend on work that produced nothing
│   ├── packlight.ts                fixed overhead: baseline context, MCP servers and skills vs their use
│   ├── ballast.ts                  context carried between tasks (prompt hook) and session replay
│   ├── waffle.ts                   output spend: replies, tool input, thinking; long replies, recaps, rewrites
│   ├── coldsnap.ts                 prompt-cache rebuilds: breaks, model switches, prefix changes, 1-hour what-if
│   ├── parrot.ts                   repeated rules, corrections and prompts (prompt hook, hashes only) and report
│   ├── allyoucaneat.ts             plan fit: API-priced spend vs pay-as-you-go, Pro and Max; a spend cap on Enterprise
│   ├── fishingrod.ts               lists the lessons behind the notices and shows one in full
│   ├── cachebuster.ts              prefix-edit guard (pre-edit hook) and session replay
│   ├── toomanycooks.ts             subagent guard (pre-tool hook), SubagentStop cost record and report
│   ├── kettle.ts                   time left on the cache, as a terminal notification (Notification hook)
│   ├── receipt.ts                  what the current git branch cost, for a commit trailer or a pull request
│   ├── dryrun.ts                   a skill, plugin or MCP server priced before it is installed
│   ├── ratemyprompt.ts             a prompt scored out of 10 on five cost criteria (rate-my-prompt, judge)
│   ├── common.ts                   argument and transcript helpers those tools share
│   └── update_prices.ts            refreshes data/model-prices.json from Claude's pricing page
├── data/model-prices.json          Claude prices per model (Haiku 3.5 to Fable 5.2), updated weekly
├── data/providers.json             equivalent offerings across providers (bazaar, crystal-ball)
├── data/plans.json                 Claude plans and list prices, Enterprise included (all-you-can-eat)
├── dashboard/index.html            the dashboard page
├── dashboard/copilot.html          the small Copilot window (/copilot)
├── dashboard/favicon.svg           the icon both pages show in the browser tab
├── tests/                          node:test suite (*.test.ts) and the installer check
├── package.json / tsconfig.json    dev dependencies (TypeScript, @types/node) and type-check settings
├── docs/                           guides (you are here)
├── CONTRIBUTING.md                 the language policy, writing a hook or a mod, adding a platform
├── CLAUDE.md                       Claude Code instructions (imports the shared rules below)
├── .github/copilot-instructions.md the shared rules for AI assistants: writing style, docs, code, architecture
└── .github/workflows/              tests, installer checks (macOS/Windows/Linux), weekly price refresh, version bumps, releases
```

## Adding a helper

The [contributing guide](../CONTRIBUTING.md) walks through a complete mod. In short:

1. Put shared logic in `agentarium/engine/` or, for anything about cost, events, outcomes, policy or insights, in the matching service in `agentarium/services/`, so every assistant uses it. Never write a platform-specific copy.
2. Write `scripts/<id>.ts`: handlers that take a `HookInput` and return decisions, exported as `hooks`, and a `main` that runs them through `hook()` from `scripts/mods.ts`.
3. Declare the mod in `scripts/mods.ts`: its settings (with an `AGENTARIUM_<ID>` switch that has `off`), tables and subscriptions, then `node scripts/build.ts hooks`. Never edit a hook file by hand.
4. Log what it did to a `<id>_events` table (`ctx.record`) so the spend report and the dashboard can show it.
5. Add tests, and document it in [the reference](reference.md), [Skills, tools and hooks](skills-tools-and-hooks.md) and [Configuration](configuration.md).


## Releasing

There's nothing to do by hand: **every pull request to `main` carries its own version, and merging it publishes the release** once the tests pass.

Users install from `main`. `install.sh`, `install.ps1` and `agentarium update` fetch it, and Claude Code adds the marketplace from it. The marketplace's plugin entry (`"source": "./"` in `.claude-plugin/marketplace.json`) is the marketplace's own checkout, so the plugin is the code at the ref the marketplace was added at: `main` for users, a pull request's head in CI, a folder for development. Each merge is a release, so `main` is always the latest version.

- **The bump happens in the pull request.** [version.yml](../.github/workflows/version.yml) works out the next patch (0.0.1 → 0.0.2) and commits `Release v0.0.2` to your branch, raising `version` in both `.claude-plugin/plugin.json` and `plugin.json`. The version matters: Claude Code only sends plugin users an update when it changes.
- **Merging publishes it.** [release.yml](../.github/workflows/release.yml) runs the tests on `main`, tags `v0.0.2` and publishes the release with generated notes and the installers attached.
- **A minor or major release.** Raise `version` in both manifests in your pull request (e.g. to `0.1.0`). A version past `main` and the latest tag is kept as it is.
- **Two pull requests open at once** both take the same number. Update the second from `main` before merging and the check bumps it again; turn on "Require branches to be up to date" to enforce that. If one slips through, nothing is released for it and the next pull request moves past it.
- **Pull requests from forks** can't be pushed to, so the check fails with the version to set: run `node .github/scripts/next_version.ts --write 0.0.2`.
- **Price updates** from the weekly workflow bump the patch in their own commit and are released too.
- **Required checks.** Commits pushed with the default token start no workflows, so the bump commit gets no test run. Add a `RELEASE_TOKEN` secret that can push to the repo and the version workflow uses it instead.

---

<p align="center"><a href="configuration.md">← Configuration</a> · <a href="README.md">All docs</a></p>
