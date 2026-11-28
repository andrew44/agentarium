/**
 * The hook and mod runtime: platform-independent, shared by every helper on every platform.
 *
 *   types.ts      HookEvent, HookInput, HookContext, Decision, ModDefinition, SettingSpec, Logger
 *   hook.ts       a payload as a HookInput; decisions back as the platform's output
 *   mod.ts        defining, validating and ordering mods; which handlers an event runs
 *   dispatch.ts   one process per hook event: every subscribed handler, one merged output
 *   settings.ts   declared settings and their validation
 *   log.ts        the one logger (never stdout)
 *
 * The mods themselves (the helpers) are declared in scripts/mods.ts.
 */
export * from './types.ts'
export { decisions, hookInput, isStop, mergeOutputs, native, render } from './hook.ts'
export { defineMod, isOff, loadModule, matches, ordered, provide, runsOn, stepsFor, switchOf, validate, type Skipped, type Step } from './mod.ts'
export { context, dispatch, parsePayload, runOwn, type Dispatched, type DispatchOptions, type StepResult } from './dispatch.ts'
export { check as checkSettings, OTHER_NAMES, problem as settingProblem, settingValue, SHARED_SETTINGS, type SettingProblem } from './settings.ts'
export { debugOn, logger } from './log.ts'
