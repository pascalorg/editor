// S5 gate (do not edit while implementing the spike): preloaded into every spike run by
// `run.test.ts`. It makes "headless" observable instead of grepping sources:
// - a renderer, a React reconciler, React Three Fiber or a DOM shim that loads fails the run;
// - the DOM globals stay undefined and cannot be assigned;
// - writes to the editor's global scene store (`useScene`) are counted.
// What it saw is written as JSON to `$S5_HEADLESS_REPORT` when the process exits.
import { readFileSync, writeFileSync } from 'node:fs'
import { plugin } from 'bun'

const FORBIDDEN_PACKAGES =
  /\/node_modules\/(react-dom|react-reconciler|scheduler|its-fine|@react-three\/[^/]+|happy-dom|@happy-dom\/[^/]+|jsdom|linkedom|canvas|@napi-rs\/canvas|skia-canvas|gl|headless-gl)\//
// three's WebGPU renderer and node-material builds; its core build has no GPU without a canvas.
const RENDERER_BUILDS = /\/node_modules\/three\/build\/three\.(webgpu|tsl)(\.min)?\.js$/
const GLOBAL_SCENE_STORE =
  /\/packages\/core\/(src\/store\/use-scene\.ts|dist\/store\/use-scene\.js)$/
const DOM_GLOBALS = [
  'window',
  'document',
  'HTMLCanvasElement',
  'OffscreenCanvas',
  'WebGLRenderingContext',
  'WebGL2RenderingContext',
  'GPU',
  'requestAnimationFrame',
]

type SceneStore = {
  getState(): { nodes: Record<string, unknown> }
  subscribe(listener: () => void): () => void
}

const report = {
  forbiddenModules: [] as string[],
  domAssignments: [] as string[],
  domPresentAtStart: [] as string[],
  webgpu: typeof (navigator as { gpu?: unknown }).gpu !== 'undefined',
  reactLoaded: false,
  globalSceneStores: 0,
  globalSceneStoreWrites: 0,
  globalSceneNodesAtExit: 0,
}
const stores: SceneStore[] = []

for (const name of DOM_GLOBALS) {
  if ((globalThis as Record<string, unknown>)[name] !== undefined)
    report.domPresentAtStart.push(name)
  Object.defineProperty(globalThis, name, {
    configurable: false,
    enumerable: false,
    get: () => undefined,
    set: () => {
      report.domAssignments.push(name)
      throw new Error(`S5 headless gate: assigning globalThis.${name} is not allowed`)
    },
  })
}

;(globalThis as Record<string, unknown>).__S5_GLOBAL_SCENE_STORE__ = (store: SceneStore) => {
  stores.push(store)
  report.globalSceneStores += 1
  store.subscribe(() => {
    report.globalSceneStoreWrites += 1
  })
}

plugin({
  name: 's5-headless-gate',
  setup(build) {
    build.onLoad({ filter: FORBIDDEN_PACKAGES }, (args) => {
      report.forbiddenModules.push(args.path)
      throw new Error(`S5 headless gate: ${args.path} may not load in a headless run`)
    })
    build.onLoad({ filter: RENDERER_BUILDS }, (args) => {
      report.forbiddenModules.push(args.path)
      throw new Error(`S5 headless gate: ${args.path} is a renderer build`)
    })
    // The editor's store is a module singleton: register it as it is created, whichever build
    // (source or dist) the run resolves.
    build.onLoad({ filter: GLOBAL_SCENE_STORE }, (args) => ({
      contents: `${readFileSync(args.path, 'utf8')}\n;globalThis.__S5_GLOBAL_SCENE_STORE__(useScene);\n`,
      loader: args.path.endsWith('.ts') ? 'ts' : 'js',
    }))
  },
})

process.on('exit', () => {
  report.reactLoaded = Object.keys(require.cache).some((key) =>
    key.includes('/node_modules/react/'),
  )
  report.globalSceneNodesAtExit = stores.reduce(
    (count, store) => count + Object.keys(store.getState().nodes).length,
    0,
  )
  const path = process.env.S5_HEADLESS_REPORT
  if (path) writeFileSync(path, JSON.stringify(report))
})
