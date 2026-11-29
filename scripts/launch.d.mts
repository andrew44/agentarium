// Types for scripts/launch.mjs, the one JavaScript file (it loads the TypeScript, so it can't be TypeScript).
/** The JavaScript for one .ts file: from the cache folder `dir`, or compiled with `strip` and cached now.
 *  Only mode 'strip' is passed: newer Node.js types have dropped 'transform', so a wider type fails to compile. */
export function compiled(path: string, dir: string, strip?: (code: string, options?: { mode?: 'strip' }) => string): string
/** Serve every .ts file this process imports from the cache folder `dir`. */
export function install(dir: string): void
/** Is this Node.js (or `version`, e.g. '22.17.1') older than 22.18? */
export function tooOld(version?: string): boolean
/** Forget `home`/node (default ~/.agentarium/node) when it names the Node.js running this. */
export function forgetCachedNode(home?: string): void
