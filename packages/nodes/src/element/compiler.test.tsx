import { expect, jest, test } from 'bun:test'
import {
  ElementNode,
  emitter,
  LevelNode,
  overridePlacement,
  registerNode,
  sceneRegistry,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import {
  Box3,
  type InstancedMesh,
  type Material,
  Matrix4,
  type MeshStandardMaterial,
  Raycaster,
  Vector3,
} from 'three'
import {
  createTestEngine,
  installMountedScene,
  CompiledNodeChildren as NodeChildren,
  OutlinerSync,
  systemViewer as useViewer,
  ViewerIsland,
} from '../__tests__/harness'
import { elementRenderDefinition } from './definition.render'

installMountedScene()

test('compiled elements mount without source meshes, retain row picking and outlines, and undo exact geometry', async () => {
  registerNode(elementRenderDefinition)
  const level = LevelNode.parse({ id: 'level_compiled', children: ['element_compiled'] })
  const element = ElementNode.parse({
    id: 'element_compiled',
    bimClass: 'building-element-proxy',
    parentId: level.id,
    containedIn: level.id,
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    placements: {
      generator: { kind: 'explicit' },
      rows: [
        { placementId: 'first', pose: [0, 0, 0, 0, 0, 0] },
        { placementId: 'second', pose: [40, 0, 0, 0, 0, 0] },
      ],
    },
  })
  useScene.setState({
    nodes: { [level.id]: level, [element.id]: element },
    rootNodeIds: [level.id],
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <NodeChildren ids={[element.id]} />
      <OutlinerSync />
    </ViewerIsland>,
  )
  try {
    await act(async () => engine.documentCompiler!.flush())
    expect(sceneRegistry.nodes.has(element.id)).toBe(false)
    expect(engine.compiler.identity.nodes.get(element.id)?.size).toBe(2)
    expect(engine.compiler.pages.size).toBe(2)
    const ancestry: string[] = []
    const clicked = (event: { node: { id: string } }) => ancestry.push(event.node.id)
    emitter.on('node:click', clicked)
    const event = {
      button: 0,
      stopped: false,
      object: engine.compiler.outline(`${element.id}#first`)[0]!,
      point: new Vector3(0, 0.25, 0.5),
      stopPropagation() {
        this.stopped = true
      },
    }
    const managed = engine.compiledRoot as typeof engine.compiledRoot & {
      __r3f: { handlers: { onPointerUp: (event: unknown) => void } }
    }
    managed.__r3f.handlers.onPointerUp(event)
    emitter.off('node:click', clicked)
    expect(ancestry).toEqual([element.id, level.id])
    const original = new Map(
      [...engine.compiler.identity.slots].map(([key, slot]) => [
        key,
        slot.primitive.matrix.toArray(),
      ]),
    )
    const siblingSlot = [...engine.compiler.identity.slots.values()].find((slot) =>
      slot.primitive.address.endsWith('#second'),
    )!
    const siblingPage = engine.compiler.pages.get(siblingSlot.pageId)!.mesh
    const ray = new Raycaster(new Vector3(0, 0.25, 5), new Vector3(0, 0, -1))
    expect(engine.compiler.pick(ray)[0]!.object.userData.subId).toBe(`${element.id}#first`)
    await act(async () => {
      useViewer.getState().setHoveredId(element.id, `${element.id}#first`)
    })
    expect(useViewer.getState().outliner.hoveredObjects).toHaveLength(1)
    expect(engine.compiler.identity.slots.size).toBe(2)
    const page = [...engine.compiler.pages.values()][0]!.mesh
    await act(async () =>
      useLiveTransforms.getState().set(element.id, { position: [2, 0, 0], rotation: 0 }),
    )
    expect([...engine.compiler.pages.values()][0]!.mesh).toBe(page)
    await act(async () => useLiveTransforms.getState().clear(element.id))
    await act(async () => {
      overridePlacement(
        useScene.document,
        { nodeId: element.id, placementId: 'first' },
        { paramOverrides: { width: 2 } },
      )
      engine.documentCompiler!.flush()
    })
    expect(engine.compiler.stats.rebuiltPages).toBe(1)
    expect(engine.compiler.pages.get(siblingSlot.pageId)!.mesh).toBe(siblingPage)
    await act(async () => {
      useScene.document.history.undo()
      engine.documentCompiler!.flush()
    })
    for (const [key, slot] of engine.compiler.identity.slots)
      expect(slot.primitive.matrix.toArray()).toEqual(original.get(key))
    const source = elementRenderDefinition.geometry!(element, {
      resolve: (id) => useScene.document.get(id) as never,
      children: [],
      siblings: [],
      parent: level,
    })
    source.updateMatrixWorld(true)
    const sourceBounds = new Box3().setFromObject(source)
    const compiledBounds = new Box3()
    for (const slot of engine.compiler.identity.slots.values())
      compiledBounds.union(new Box3().setFromObject(engine.compiler.proxy(slot)))
    expect(compiledBounds.min.toArray()).toEqual(sourceBounds.min.toArray())
    expect(compiledBounds.max.toArray()).toEqual(sourceBounds.max.toArray())
    expect(engine.compiler.outline(`${element.id}#first`)[0]!.matrixWorld).toBeInstanceOf(Matrix4)
  } finally {
    await renderer.unmount()
    await engine.dispose()
    jest.useFakeTimers()
  }
})

test('a 10k-row document edit builds one row, one page, and undoes without changing sibling buffers', async () => {
  jest.useRealTimers()
  registerNode(elementRenderDefinition)
  const element = ElementNode.parse({
    id: 'element_large',
    containedIn: null,
    bimClass: 'building-element-proxy',
    parentId: null,
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    placements: {
      generator: { kind: 'explicit' },
      rows: Array.from({ length: 10_000 }, (_, i) => ({
        placementId: `row_${i}`,
        pose: [(i % 100) / 4, 0, Math.floor(i / 100) / 4, 0, 0, 0],
      })),
    },
  })
  useScene.setState({ nodes: { [element.id]: element }, rootNodeIds: [element.id] })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <NodeChildren ids={[element.id]} />
    </ViewerIsland>,
  )
  try {
    engine.documentCompiler!.flush()
    expect(engine.compiler.pages.size).toBe(20)
    const untouched = [...engine.compiler.pages.values()].slice(1).map((page) => page.mesh)
    const times: number[] = []
    for (let i = 0; i < 15; i++) {
      overridePlacement(
        useScene.document,
        { nodeId: element.id, placementId: 'row_0' },
        { pose: [0.01 * i, 0, 0, 0, 0, 0] },
      )
      const start = process.threadCpuUsage()
      engine.documentCompiler!.flush()
      const cpu = process.threadCpuUsage(start)
      times.push((cpu.user + cpu.system) / 1000)
      expect(engine.compiler.stats.rebuiltPages).toBeLessThanOrEqual(1)
    }
    times.sort((a, b) => a - b)
    console.log(
      JSON.stringify({
        rows: 10_000,
        documentCompilerEditP95CpuMs: times[13],
        pages: engine.compiler.pages.size,
      }),
    )
    expect(times[13]!).toBeLessThan(4)
    expect(
      [...engine.compiler.pages.values()].filter((page) => untouched.includes(page.mesh)),
    ).toHaveLength(19)
    expect(sceneRegistry.nodes.has(element.id)).toBe(false)
  } finally {
    await renderer.unmount()
    await engine.dispose()
    jest.useFakeTimers()
  }
}, 30_000)

test.each(['rack-hall', 'colosseum-arc'] as const)(
  '%s compiled addresses retain source geometry bounds and material slots',
  async (name) => {
    const { ELEMENT_FRAGMENTS } = await import('./fragments')
    const { createElementTransformResolver } = await import('@pascal-app/core')
    registerNode(elementRenderDefinition)
    useViewer.setState({ textures: true, shading: 'rendered', colorPreset: 'clay' })
    const sample = ELEMENT_FRAGMENTS[name].build()
    useScene.setState(sample.doc.snapshot())
    const { engine } = await createTestEngine({ paused: true, externalLoop: true })
    const renderer = await create(<ViewerIsland engine={engine} drivesFrames={false} paused />)
    try {
      engine.documentCompiler!.flush()
      const transforms = createElementTransformResolver(useScene.document)
      for (const node of useScene.document.byKind('element')) {
        const source = elementRenderDefinition.geometry!(node as never, {
          resolve: (id) => useScene.document.get(id) as never,
          children: [...useScene.document.byParent(node.id)],
          hosted: (id) => useScene.document.byHost(id),
          siblings: [],
          parent: null,
          materials: useScene.document.view().materials,
        })
        source.matrixAutoUpdate = false
        source.matrix.fromArray(transforms.resolve({ nodeId: node.id as `element_${string}` }))
        source.updateMatrixWorld(true)
        const sourceBox = new Box3()
        source.traverse((object) => {
          const mesh = object as InstancedMesh
          if (!mesh.isMesh) return
          mesh.geometry.computeBoundingBox()
          for (let i = 0; i < (mesh.isInstancedMesh ? mesh.count : 1); i++) {
            const matrix = new Matrix4()
            if (mesh.isInstancedMesh) mesh.getMatrixAt(i, matrix)
            matrix.premultiply(mesh.matrixWorld)
            sourceBox.union(mesh.geometry.boundingBox!.clone().applyMatrix4(matrix))
          }
        })
        const compiledBox = new Box3()
        const sourceMaterials = new Set<unknown>()
        source.traverse((object) => {
          if ('material' in object) sourceMaterials.add(object.material)
        })
        for (const key of engine.compiler.identity.nodes.get(node.id) ?? []) {
          const slot = engine.compiler.identity.slots.get(key)!
          compiledBox.union(new Box3().setFromObject(engine.compiler.proxy(slot)))
          const appearance = (value: unknown) => {
            const material = value as Material & MeshStandardMaterial
            return {
              type: material.type,
              color: material.color?.getHex(),
              opacity: material.opacity,
              transparent: material.transparent,
              side: material.side,
              roughness: material.roughness,
              metalness: material.metalness,
              map: !!material.map,
              normalMap: !!material.normalMap,
            }
          }
          expect([...sourceMaterials].map(appearance)).toContainEqual(
            appearance(slot.primitive.material),
          )
          expect(engine.compiler.identity.fromGpu(slot.pageId, slot.instanceId)).toBe(slot)
        }
        expect(compiledBox.isEmpty()).toBe(sourceBox.isEmpty())
        if (!sourceBox.isEmpty()) {
          for (let i = 0; i < 3; i++) {
            expect(compiledBox.min.getComponent(i)).toBeCloseTo(sourceBox.min.getComponent(i), 4)
            expect(compiledBox.max.getComponent(i)).toBeCloseTo(sourceBox.max.getComponent(i), 4)
          }
        }
      }
    } finally {
      await renderer.unmount()
      await engine.dispose()
      sample.doc.dispose()
    }
  },
)
