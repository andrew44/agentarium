// Types for scripts/launch.mjs, the one JavaScript file (it loads the TypeScript, so it can't be TypeScript).
/** The JavaScript for one .ts file: from the cache folder `dir`, or compiled with `strip` and cached now. */
export function compiled(path: string, dir: string, strip?: (code: string, options?: { mode?: 'strip' | 'transform' }) => string): string
/** Serve every .ts file this process imports from the cache folder `dir`. */
export function install(dir: string): void
