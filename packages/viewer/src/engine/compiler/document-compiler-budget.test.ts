import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNode, ElementNode, isElementNode, LevelNode } from '@pascal-app/core'
import { loadSceneProgressively, SceneDocument } from '@pascal-app/core/document'
import { BoxGeometry, Matrix4, MeshStandardMaterial, PerspectiveCamera } from 'three'
import { createTestEngine } from '../../components/viewer/__tests__/test-engine'
import type { CompilerBuild } from './document-compiler'

const box = new BoxGeometry(1, 1, 1)
const material = new MeshStandardMaterial()
/** Longer than any frame has for work: what costs this takes a frame of its own. */
const FINISH_MS = 120

/** More parts than one packet carries make the load arrive in several. */
function scene(storeys = 3, parts = 1200) {
  const levels = Array.from({ length: storeys }, (_, level) =>
    LevelNode.parse({
      id: `level_${level}`,
      level,
      children: Array.from({ length: parts }, (_, i) => `element_${level}_${i}`),
    }),
  )
  const elements = levels.flatMap((level) =>
    level.children.map((id) =>
      ElementNode.parse({
        id,
        parentId: level.id,
        containedIn: level.id,
        bimClass: 'building-element-proxy',
      }),
    ),
  )
  const nodes: AnyNode[] = [...levels, ...elements]
  return {
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: levels.map((level) => level.id),
  }
}

const original = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] as const
let step: FrameRequestCallback = () => {}
let now = 0
beforeEach(() => {
  now = 0
  globalThis.requestAnimationFrame = (next) => {
    step = next
    return 1
  }
  globalThis.cancelAnimationFrame = () => {}
})
afterEach(() => {
  ;[globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = original
})

/** The compiler as the engine runs it, over parts a worker builds and this thread finishes. */
async function fixture(
  finishes: (node: AnyNode) => boolean,
  atOnce = false,
  adapter: { hydrating?(): boolean; never?(node: AnyNode): boolean } = {},
) {
  const { engine, renderer } = await createTestEngine({ now: () => now, bridgeGlobalDemand: false })
  const document = new SceneDocument()
  const asked: string[] = []
  const finished: string[] = []
  const build = (node: AnyNode): CompilerBuild => ({
    dependencies: [],
    inputs: {},
    primitives: [
      {
        key: node.id,
        address: node.id,
        nodeId: node.id,
        storeyId: '',
        geometryHash: 'box',
        material,
        repeated: true,
        matrix: new Matrix4(),
        part: {
          partId: 'body',
          materialSlot: 'body',
          positions: box.attributes.position!.array as Float32Array,
          normals: box.attributes.normal!.array as Float32Array,
          indices: box.index!.array as Uint16Array,
          bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
        },
      },
    ],
  })
  const stop = engine.compileDocument(document, {
    owns: (node) => isElementNode(node) && finishes(node),
    preview: () => null,
    changed: () => {},
    inputs: () => ({}),
    hydrating: adapter.hydrating,
    build: (node) => {
      if (adapter.never?.(node)) return new Promise(() => {})
      if (atOnce) return build(node)
      return (async () => {
        asked.push(node.id)
        await Promise.resolve()
        return engine.documentCompiler!.admitResult(() => {
          now += FINISH_MS
          finished.push(node.id)
          return build(node)
        })
      })()
    },
  })
  const tick = async () => {
    now += 21
    step(now)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  return {
    engine,
    renderer,
    document,
    asked,
    finished,
    tick,
    compiler: engine.documentCompiler!,
    async dispose() {
      stop()
      await engine.dispose()
      document.dispose()
    },
  }
}

test('what waits for its frame outlives the packets of a load', async () => {
  const late = new Set(['element_0_0', 'element_0_1', 'element_0_2', 'element_0_3'])
  const f = await fixture((node) => late.has(node.id))
  let packets = 0
  const waited: number[] = []
  try {
    await loadSceneProgressively(f.document, scene(), {
      activeLevel: 'level_0',
      createWorker: () => {
        throw new Error('No worker')
      },
      onStage: async () => {
        packets++
        const before = f.finished.length
        await f.tick()
        expect(f.finished.length - before).toBeLessThanOrEqual(1)
        waited.push(f.asked.length - f.finished.length)
      },
    })
    expect(packets).toBeGreaterThan(2)
    // Some of it was there when the next packet landed.
    expect(waited.slice(0, -1).some((left) => left > 0)).toBe(true)
    for (let i = 0; i < 20 && f.compiler.pendingCount; i++) await f.tick()
    expect(f.compiler.pendingCount).toBe(0)
    // Nothing was asked for twice, or lost.
    expect([...f.asked].sort()).toEqual([...late])
    expect([...f.finished].sort()).toEqual([...late])
    expect([...late].every((id) => f.engine.compiler.identity.nodes.has(id))).toBe(true)
  } finally {
    await f.dispose()
  }
})

test('a flush while the engine is paused waits for no frame, and only until it ends', async () => {
  const f = await fixture(() => true, true)
  const { compiler } = f.engine
  try {
    await loadSceneProgressively(f.document, scene(1, 1), {
      activeLevel: 'level_0',
      createWorker: () => {
        throw new Error('No worker')
      },
      onStage: f.tick,
    })
    for (let i = 0; i < 20 && f.compiler.pendingCount; i++) await f.tick()
    expect(f.compiler.pendingCount).toBe(0)

    f.engine.setPaused(true)
    // A worker answers in the middle of the publication, which waits for that answer.
    let admitted = 0
    let published = 0
    compiler.workers = {} as NonNullable<typeof compiler.workers>
    compiler.applyAsync = async (patch) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      await f.compiler.admitResult(() => admitted++)
      published++
      return compiler.apply(patch)
    }
    // The first finds nothing to do, and ends while the next is at work.
    const idle = f.compiler.flush()
    f.document.load(f.document.snapshot())
    await Promise.all([idle, f.compiler.flush()])
    expect([admitted, published]).toEqual([1, 1])
    expect(compiler.identity.nodes.has('element_0_0')).toBe(true)

    // Left waiting for a frame, it is turned away when the engine goes.
    f.compiler.admitResult(() => admitted++).catch(() => {})
    expect(admitted).toBe(1)
  } finally {
    await f.dispose()
  }
})

test('a download that never ends holds back readiness, and no picture', async () => {
  const f = await fixture(() => true, true, {
    hydrating: () => true,
    never: (node) => node.id === 'element_0_1',
  })
  try {
    f.engine.setCamera(new PerspectiveCamera())
    await loadSceneProgressively(f.document, scene(1, 3), {
      activeLevel: 'level_0',
      createWorker: () => {
        throw new Error('No worker')
      },
      onStage: f.tick,
    })
    for (let i = 0; i < 20; i++) await f.tick()
    expect(f.engine.compiler.identity.nodes.has('element_0_0')).toBe(true)
    expect(f.compiler.pendingCount).toBe(1)

    f.renderer.renders = 0
    for (let i = 0; i < 40; i++) {
      f.engine.requestFrame('camera')
      await f.tick()
    }
    expect(f.renderer.renders).toBeGreaterThanOrEqual(39)
    expect(f.compiler.pendingCount).toBe(1)
  } finally {
    await f.dispose()
  }
})
