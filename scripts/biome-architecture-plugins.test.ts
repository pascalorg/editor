import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The review-architecture plugins in biome.jsonc exempt legacy files with `!` entries. Each entry
// must still violate its rule, so the list only shrinks as legacy code is migrated.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BATCHED_MESH = './scripts/biome/batched-mesh-construction.grit'
const GLOBAL_SCENE_READ = './scripts/biome/global-scene-read.grit'
const NODE_SPREAD = './scripts/biome/node-spread.grit'
const PLUGINS = [
  NODE_SPREAD,
  './scripts/biome/kind-switch.grit',
  './scripts/biome/move-handler-scene-write.grit',
  './scripts/biome/shift-snap-bypass.grit',
  GLOBAL_SCENE_READ,
  BATCHED_MESH,
]

type Override = { includes?: string[]; plugins?: string[] }

/** One Biome run over a plugin's exempted files: seconds on a laptop, more on a CI runner. */
const LINT_TIMEOUT_MS = 120_000
const config = Bun.JSONC.parse(await Bun.file(join(root, 'biome.jsonc')).text()) as {
  overrides: Override[]
}
const scratch = mkdtempSync(join(tmpdir(), 'biome-architecture-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** Plugin diagnostics per file (repo-relative) with only `plugin` enabled and no exemptions. */
function pluginErrorsByFile(plugin: string, files: string[]): Map<string, number> {
  const dir = mkdtempSync(join(scratch, 'config-'))
  writeFileSync(
    join(dir, 'biome.json'),
    JSON.stringify({ linter: { rules: { preset: 'none' } }, plugins: [join(root, plugin)] }),
  )
  const run = Bun.spawnSync(
    [
      join(root, 'node_modules/.bin/biome'),
      'lint',
      `--config-path=${dir}`,
      '--reporter=json',
      '--max-diagnostics=none',
      ...files,
    ],
    { cwd: root, stderr: 'ignore' },
  )
  const output = run.stdout.toString()
  let report: { diagnostics: { category: string; location?: { path?: string } }[] }
  try {
    report = JSON.parse(output)
  } catch {
    throw new Error(`Biome could not lint with ${plugin}:\n${output.slice(0, 600)}`)
  }
  const errors = new Map<string, number>()
  for (const diagnostic of report.diagnostics) {
    if (diagnostic.category !== 'plugin' || !diagnostic.location?.path) continue
    const file = relative(root, resolve(root, diagnostic.location.path))
    errors.set(file, (errors.get(file) ?? 0) + 1)
  }
  return errors
}

function overrideOf(plugin: string): Override | undefined {
  return config.overrides.find((entry) => entry.plugins?.includes(plugin))
}

/** `!` entries naming one file: the exemptions the shrinking check holds to their rule. */
function exemptions(override: Override | undefined): string[] {
  return (override?.includes ?? [])
    .filter((entry) => entry.startsWith('!') && !entry.includes('*'))
    .map((entry) => entry.slice(1))
}

describe('review-architecture Biome plugins', () => {
  for (const plugin of PLUGINS) {
    const override = overrideOf(plugin)
    const legacy = exemptions(override)

    test(`${plugin} is enabled`, () => {
      expect(override).toBeDefined()
    })

    let violating: Map<string, number> | undefined
    for (const file of legacy)
      test(
        `${plugin}: legacy ${file} still violates`,
        () => {
          violating ??= pluginErrorsByFile(plugin, legacy)
          if (!violating.get(file))
            throw new Error(
              `${file} no longer violates ${plugin}. Delete its "!${file}" entry from biome.jsonc so the rule covers it.`,
            )
        },
        // The first test of a plugin lints every exempted file in one Biome run for the others.
        LINT_TIMEOUT_MS,
      )
  }
})

test('node-spread refuses a written out spread of a node of any kind, and only that', () => {
  const head = `import type { AnyNode } from '@pascal-app/core'
declare const node: AnyNode
declare const patch: Partial<AnyNode>
export const made =`
  const errorsOf = (value: string) => {
    const file = join(scratch, 'node-spread.ts')
    writeFileSync(file, `${head} ${value}\n`)
    return pluginErrorsByFile(NODE_SPREAD, [file]).get(relative(root, file)) ?? 0
  }
  for (const refused of [
    '{ ...node, ...patch } as AnyNode',
    '({ ...node, ...patch }) as AnyNode',
    '{ ...patch, name: null } as Partial<AnyNode>',
    "{ id: 'x', ...node } as AnyNode & { id: string }",
    '{\n  ...node,\n  children: [],\n} as AnyNode',
  ])
    expect(errorsOf(refused)).toBe(1)
  for (const allowed of ["{ id: 'x', list: [...[1]] } as unknown as AnyNode", 'node as AnyNode'])
    expect(errorsOf(allowed)).toBe(0)
})

test('batched-mesh-construction refuses a constructed BatchedMesh, and only that', () => {
  const errorsOf = (source: string) => {
    const file = join(scratch, 'batched-mesh.ts')
    writeFileSync(
      file,
      `import * as THREE from 'three'\nimport { BatchedMesh, InstancedMesh, type Mesh } from 'three'\n${source}\n`,
    )
    return pluginErrorsByFile(BATCHED_MESH, [file]).get(relative(root, file)) ?? 0
  }
  for (const refused of [
    'export const mesh = new BatchedMesh(4, 24, 36)',
    'export const mesh = new THREE.BatchedMesh(4, 24, 36)',
    'export const make = () => ({\n  mesh: new BatchedMesh(\n    4,\n    24,\n  ),\n})',
  ])
    expect(errorsOf(refused)).toBe(1)
  for (const allowed of [
    'export const mesh = new InstancedMesh(undefined, undefined, 4)',
    'export const isBatch = (mesh: Mesh) => mesh instanceof BatchedMesh',
    '// new BatchedMesh(4, 24, 36)\nexport const note = "new BatchedMesh(4)"',
  ])
    expect(errorsOf(allowed)).toBe(0)
})

// Non-UI code in the built-in kinds computes on the scene it is handed — a detached scene, a
// definition hook's context, a store passed in — so several scenes can compute in one process
// (DECISIONS.md E-018). `global-scene-read` refuses the editor's own store and the singletons
// that read it in `packages/nodes/src/**/*.ts`. Live interaction (drag sessions, tool commits,
// paint commits, inspector actions, viewer integration) keeps the editor's store and is exempted
// file by file; that list only shrinks.
describe('global-scene-read', () => {
  const override = overrideOf(GLOBAL_SCENE_READ)
  const includes = override?.includes ?? []
  const exempt = exemptions(override)

  test('the rule file exists', () => {
    expect(existsSync(join(root, GLOBAL_SCENE_READ))).toBe(true)
  })

  test('covers every non-test .ts file of packages/nodes/src, exempting by path only', () => {
    expect(includes.some((entry) => /^packages\/nodes\/src\/\*\*(\/\*\.ts)?$/.test(entry))).toBe(
      true,
    )
    // Wildcard exclusions may only drop tests, benches and fixtures; anything else is a file.
    const wildcards = includes.filter((entry) => entry.startsWith('!') && entry.includes('*'))
    expect(
      wildcards.filter(
        (entry) =>
          !/^!\*\*\/(\*\.test\.tsx?|__tests__\/\*\*|__bench__\/\*\*|__fixtures__\/\*\*)$/.test(
            entry,
          ),
      ),
    ).toEqual([])
  })

  const FLAGGED: Record<string, string> = {
    'a read of the store': `import { useScene } from '@pascal-app/core'
export const nodes = () => useScene.getState().nodes
`,
    'a read split over lines': `import { type AnyNodeId, useScene } from '@pascal-app/core'
export function rename(id: AnyNodeId) {
  useScene
    .getState()
    .updateNode(id, { name: 'x' })
}
`,
    'a default taken from the store': `import { type AnyNode, useScene } from '@pascal-app/core'
export function count(nodes: Record<string, AnyNode> = useScene.getState().nodes) {
  return Object.keys(nodes).length
}
`,
    'getState kept for later': `import { useScene } from '@pascal-app/core'
const read = useScene.getState
export const nodes = () => read().nodes
`,
    'a write': `import { useScene } from '@pascal-app/core'
export const clear = () => useScene.setState({ nodes: {} })
`,
    'a subscription': `import { useScene } from '@pascal-app/core'
export const watch = (listener: () => void) => useScene.subscribe(listener)
`,
    'the store as a hook': `import { useScene } from '@pascal-app/core'
export const useNodes = () => useScene((state) => state.nodes)
`,
    'the store handed to a helper': `import { runAsSingleSceneHistoryStep, useScene } from '@pascal-app/core'
export const step = (run: () => void) => runAsSingleSceneHistoryStep(useScene, run)
`,
    'the store renamed on import': `import { useScene as scene } from '@pascal-app/core'
export const nodes = () => scene.getState().nodes
`,
    "the editor's support index": `import { spatialGridManager } from '@pascal-app/core'
export const support = (levelId: string) =>
  spatialGridManager.getSlabSupportForItem(levelId, [0, 0, 0], [1, 1, 1], [0, 0, 0])
`,
    "the editor's document": `import { getSceneDocument } from '@pascal-app/core'
export const document = () => getSceneDocument()
`,
    "the editor's runtime": `import { liveSceneRuntime } from '@pascal-app/core/runtime'
export const nodes = () => liveSceneRuntime.reader().nodes
`,
    'the store through a namespace import': `import * as core from '@pascal-app/core'
export const nodes = () => core.useScene.getState().nodes
`,
    'the store through a dynamic import': `export const nodes = async () => (await import('@pascal-app/core')).useScene.getState().nodes
`,
    'the store destructured from a dynamic import': `export async function nodes() {
  const { useScene } = await import('@pascal-app/core')
  return useScene.getState().nodes
}
`,
    'the store re-exported under another name': `export { useScene as editorScene } from '@pascal-app/core'
`,
    'a read beside a function that is handed a store of the same name': `import { type SceneStore, useScene } from '@pascal-app/core'
export const handed = (useScene: SceneStore) => useScene.getState().nodes
export const live = () => useScene.getState().nodes
`,
    'a read after a block that declares the name': `import { type SceneStore, useScene } from '@pascal-app/core'
export function nodes(injected: SceneStore, early: boolean) {
  if (early) {
    const useScene = injected
    return useScene.getState().nodes
  }
  return useScene.getState().nodes
}
`,
    'the store destructured from a namespace import': `import * as core from '@pascal-app/core'
export function nodes() {
  const { useScene: store } = core
  return store.getState().nodes
}
`,
  }

  const CLEAN: Record<string, string> = {
    'a store it is handed': `import type { SceneStore } from '@pascal-app/core/runtime'
export const nodes = (store: SceneStore) => store.getState().nodes
`,
    'a runtime it is handed': `import type { SceneRuntime } from '@pascal-app/core/runtime'
export const nodes = (runtime: SceneRuntime) => runtime.reader().nodes
`,
    'the context it is handed': `import type { AnyNodeId, GeometryContext } from '@pascal-app/core'
export const nodeOf = (ctx: GeometryContext, id: AnyNodeId) => ctx.resolve(id) ?? ctx.sceneNodes?.[id]
`,
    'the support index in scope': `import { activeSpatialGrid } from '@pascal-app/core/spatial-grid'
export const support = (levelId: string) =>
  activeSpatialGrid().getSlabSupportForItem(levelId, [0, 0, 0], [1, 1, 1], [0, 0, 0])
`,
    'the store named in a type': `import { type AnyNode, useScene } from '@pascal-app/core'
type Nodes = ReturnType<typeof useScene.getState>['nodes']
export const first = (nodes: Nodes): AnyNode | undefined => Object.values(nodes)[0]
`,
    'another object with a getState': `const store = { getState: () => ({ nodes: {} }) }
export const nodes = () => store.getState().nodes
`,
    'a mention in a comment or a string': `// useScene.getState() is the editor's store; this file does not read it.
export const note = 'useScene.getState()'
`,
    'a store it is handed under the same name': `import type { SceneStore } from '@pascal-app/core/runtime'
export const nodes = (useScene: SceneStore) => useScene.getState().nodes
`,
    'a store it creates under the same name': `import { createSceneEnvironment, createSceneStore } from '@pascal-app/core/runtime'
const useScene = createSceneStore(createSceneEnvironment('local'))
export const nodes = () => useScene.getState().nodes
`,
    'a handed store beside the name in a type': `import { type SceneStore, useScene } from '@pascal-app/core'
export const handed = (useScene: SceneStore) => useScene.getState().nodes
export type Editor = typeof useScene
`,
    'a store declared under the same name in the enclosing block': `import { type SceneStore, useScene } from '@pascal-app/core'
export function nodes(injected: SceneStore) {
  {
    const useScene = injected
    return useScene.getState().nodes
  }
}
export type Live = typeof useScene
`,
    'a parameter named like the namespace import': `import * as core from '@pascal-app/core'
type Injected = { useScene: { getState(): { nodes: object } } }
export const nodes = (core: Injected) => core.useScene.getState().nodes
export type Node = core.AnyNode
`,
  }

  const cases = new Map<string, string>()
  let errors: Map<string, number> | undefined
  const errorsOf = (name: string) => {
    if (!errors) {
      const dir = mkdtempSync(join(scratch, 'global-scene-read-'))
      for (const [index, [label, source]] of [
        ...Object.entries(FLAGGED),
        ...Object.entries(CLEAN),
      ].entries()) {
        const file = join(dir, `case-${index}.ts`)
        writeFileSync(file, source)
        cases.set(label, relative(root, file))
      }
      errors = pluginErrorsByFile(GLOBAL_SCENE_READ, [...cases.values()])
    }
    return errors.get(cases.get(name)!) ?? 0
  }

  for (const name of Object.keys(FLAGGED))
    test(`flags ${name}`, () => {
      expect(errorsOf(name)).toBeGreaterThan(0)
    })
  for (const name of Object.keys(CLEAN))
    test(`allows ${name}`, () => {
      expect(errorsOf(name)).toBe(0)
    })

  // The data facets of a definition are what a headless host loads: they read only the scene and
  // context they are handed, and are never exempt.
  const FACETS =
    'packages/nodes/src/**/{definition,definition.render,geometry,floorplan,measurement,quick-measurement,documentation,ports}.ts'
  const facets = [...new Bun.Glob(FACETS).scanSync({ cwd: root })].sort()

  test("a definition's data facets are not exempt", () => {
    expect(facets.length).toBeGreaterThan(200)
    expect(exempt.filter((file) => facets.includes(file))).toEqual([])
  })

  test(
    "a definition's data facets read no global scene",
    () => {
      const violating = pluginErrorsByFile(GLOBAL_SCENE_READ, facets)
      expect([...violating.keys()].sort()).toEqual([])
    },
    LINT_TIMEOUT_MS,
  )

  test(
    'every other global read in packages/nodes/src is in an exempt file',
    () => {
      const sources = [
        ...new Bun.Glob('packages/nodes/src/**/*.ts').scanSync({ cwd: root }),
      ].filter((file) => !/(\.test\.ts|\.d\.ts)$|\/(__tests__|__bench__|__fixtures__)\//.test(file))
      const violating = pluginErrorsByFile(GLOBAL_SCENE_READ, sources)
      expect([...violating.keys()].filter((file) => !exempt.includes(file)).sort()).toEqual([])
    },
    LINT_TIMEOUT_MS,
  )

  // 113 files read the editor's store before the rule; the 11 that compute (definition facets,
  // plan dimensions, duct parametric companions, lean-to post support, the rendered-face scene
  // check) take their scene explicitly, and the 102 live interaction files are exempt. A live part
  // split out of a computing file joins a `.tsx` or an exempt file; this ceiling only comes down.
  test('exemptions do not grow', () => {
    expect(exempt.length).toBeLessThanOrEqual(102)
  })
})
