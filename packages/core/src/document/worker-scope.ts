/**
 * Import first in every worker entry. Next compiles worker chunks as client code, which replaces
 * `typeof window` with `"object"`, so guarded module-level reads such as three's `__THREE__`
 * registration throw `window is not defined` while the worker evaluates. Aliasing the worker
 * global keeps those reads valid; DOM APIs remain absent.
 */
declare const WorkerGlobalScope: (new () => unknown) | undefined
const scope = globalThis as { window?: unknown }
if (typeof WorkerGlobalScope !== 'undefined' && scope.window === undefined)
  scope.window = globalThis

export {}
