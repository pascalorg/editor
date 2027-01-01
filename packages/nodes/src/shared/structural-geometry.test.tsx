import { expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  CeilingNode,
  ColumnNode,
  emitter,
  GeometryArtifactManifest,
  ItemNode,
  LevelNode,
  registerNode,
  SlabNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useRegistry,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { useRef } from 'react'
import { type Group, Raycaster, Vector3 } from 'three'
import {
  CompiledNodeChildren,
  createTestEngine,
  documentMatrix,
  FloorElevationSystem,
  GeometrySystem,
  installMountedScene,
  Mover,
  paintSurfaceMeshes,
  systemViewer,
  ViewerIsland,
} from '../__tests__/harness'
import { ceilingRenderDefinition } from '../ceiling/definition.render'
import { ceilingPaint } from '../ceiling/paint'
import { columnRenderDefinition } from '../column/definition.render'
import { columnPaint } from '../column/paint'
import { itemRenderDefinition } from '../item/definition.render'
import { slabRenderDefinition } from '../slab/definition.render'
import { slabPaint } from '../slab/paint'
import { clearPartHighlight, setPartHighlight } from './part-inspection'

installMountedScene()
const square = (size: number): [number, number][] => [
  [0, 0],
  [size, 0],
  [size, size],
  [0, size],
]
function fallback({ node }: { node: AnyNode }) {
  const ref = useRef<Group>(null!)
  useRegistry(node.id, node.type, ref)
  return <group ref={ref} userData={{ fallback: true }} />
}
const renderer = { kind: 'parametric', module: async () => ({ default: fallback }) } as const
async function mount(nodes: AnyNode[], ids: string[]) {
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: [nodes[0]!.id],
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const view = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <CompiledNodeChildren ids={ids} />
      <FloorElevationSystem />
      <GeometrySystem />
    </ViewerIsland>,
  )
  const settle = async (action?: () => void) =>
    act(async () => {
      action?.()
      await engine.documentCompiler!.settle(() => Promise.resolve())
      await view.advanceFrames(1, 1 / 60)
    })
  await settle()
  return {
    view,
    engine,
    compiler: engine.compiler,
    settle,
    dispose: async () => {
      await view.unmount()
      await engine.dispose()
    },
  }
}

test('slab, underside and column frames publish with scalar yaw and one lift, swap script owners and cancel a drag', async () => {
  registerNode({ ...columnRenderDefinition, renderer })
  registerNode({ ...slabRenderDefinition, renderer })
  registerNode(ceilingRenderDefinition)
  const level = LevelNode.parse({ id: 'level_struct', height: 3 })
  const slab = SlabNode.parse({
    id: 'slab_struct',
    parentId: level.id,
    polygon: square(4),
    elevation: 0.4,
  })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_struct',
    parentId: level.id,
    polygon: square(4),
    height: 2.8,
  })
  const column = ColumnNode.parse({
    id: 'column_struct',
    parentId: level.id,
    position: [2, 0.2, 2],
    rotation: 0.7,
  })
  const { compiler, settle, dispose } = await mount(
    [level, slab, ceiling, column],
    [slab.id, ceiling.id, column.id],
  )
  const frame = (id: string) => compiler.standIns.get(id)!
  try {
    expect(compiler.islandNodes.size).toBe(0)
    expect(compiler.standIns.size).toBe(3)
    expect(frame(slab.id).position.y).toBe(0)
    expect(frame(ceiling.id).position.y).toBeCloseTo(2.79)
    expect(frame(column.id).position.y).toBeCloseTo(0.6)
    expect(frame(column.id).rotation.y).toBeCloseTo(0.7)
    const before = useScene.document.revision()
    await settle(() =>
      useLiveTransforms.getState().set(column.id, { position: [12, 1, 0], rotation: 1.1 }),
    )
    for (const [axis, at] of [12, 1, 0].entries())
      expect(frame(column.id).position.getComponent(axis)).toBeCloseTo(at, 9)
    expect(frame(column.id).rotation.y).toBeCloseTo(1.1)
    await settle(() => useLiveTransforms.getState().clear(column.id))
    expect(frame(column.id).position.y).toBeCloseTo(0.6)
    expect(useScene.document.revision()).toBe(before)
    expect(frame(column.id).children.length).toBe(0)
    const script = {
      kind: 'script',
      script: 'a'.repeat(64),
      artifact: 'b'.repeat(64),
      manifest: GeometryArtifactManifest.parse({
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        triangles: 2,
      }),
    }
    for (const [id, key] of [
      [column.id, 'source'],
      [slab.id, 'surfaceScript'],
    ] as const) {
      await settle(() => useLiveNodeOverrides.getState().set(id, { [key]: script }))
      expect(compiler.identity.nodes.has(id)).toBe(false)
      expect(sceneRegistry.mounted.get(id)?.userData.fallback).toBe(true)
      await settle(() => useLiveNodeOverrides.getState().clear(id))
      expect(sceneRegistry.mounted.has(id)).toBe(false)
      expect(compiler.identity.nodes.has(id)).toBe(true)
    }
    expect(frame(column.id).position.y).toBeCloseTo(0.6)
  } finally {
    await dispose()
  }
})

test('room and manual ceiling paint, a moving child cut and the optional non-pickable upper cap reach compiled pages', async () => {
  registerNode(ceilingRenderDefinition)
  registerNode({ ...itemRenderDefinition, renderer })
  const level = LevelNode.parse({ id: 'level_paint', height: 3 })
  const region = { id: 'patch', polygon: square(1), finish: 'library:blue' }
  const zone = ZoneNode.parse({
    id: 'zone_paint',
    name: 'Room',
    parentId: level.id,
    polygon: square(4),
    ceiling: { regions: [region] },
  })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_paint',
    parentId: level.id,
    zoneId: zone.id,
    polygon: square(4),
    height: 3,
    boundary: 'auto',
    children: ['item_cut'],
  })
  const fixture = ItemNode.parse({
    id: 'item_cut',
    parentId: ceiling.id,
    position: [2, 0, 2],
    asset: {
      id: 'cut',
      name: 'Fixture',
      category: 'lighting',
      src: '/fixture.glb',
      attachTo: 'ceiling',
      recessed: true,
      dimensions: [1, 0.2, 1],
    },
  })
  const manual = CeilingNode.parse({
    id: 'ceiling_manual',
    parentId: level.id,
    polygon: square(2).map(([x, z]) => [x + 10, z]),
    height: 3,
  })
  const previous = systemViewer.getState().showCeilingTops
  systemViewer.setState({ showCeilingTops: false })
  const { compiler, settle, dispose } = await mount(
    [level, zone, ceiling, fixture, manual],
    [ceiling.id, manual.id],
  )
  const parts = (id = ceiling.id) =>
    [...compiler.identity.nodes.get(id)!].map(
      (key) => compiler.identity.slots.get(key)!.primitive.part,
    )
  const hit = (x: number) =>
    compiler.pick(new Raycaster(new Vector3(x, 0, 2), new Vector3(0, 1, 0))).length
  try {
    expect(parts().map((p) => p.materialSlot)).toContain('region:patch')
    expect(parts().some((p) => p.partId === 'ceiling-cap')).toBe(false)
    expect(hit(2)).toBe(0)
    expect(hit(3)).toBeGreaterThan(0)
    expect(sceneRegistry.mounted.get(fixture.id)!.getWorldPosition(new Vector3()).y).toBeCloseTo(
      2.99,
    )
    await settle(() =>
      useLiveTransforms.getState().set(fixture.id, { position: [3, 0, 2], rotation: 0 }),
    )
    expect(hit(2)).toBeGreaterThan(0)
    expect(hit(3)).toBe(0)
    await settle(() => useLiveTransforms.getState().clear(fixture.id))
    expect(hit(2)).toBe(0)
    await settle(() => systemViewer.setState({ ceilingGrids: new Map([[ceiling.id, true]]) }))
    expect(parts().find((p) => p.partId === 'ceiling-grid')).toMatchObject({ pickable: false })
    await settle(() => systemViewer.setState({ showCeilingTops: true, ceilingGrids: undefined }))
    expect(parts().some((p) => p.partId === 'ceiling-grid')).toBe(false)
    expect(parts().find((p) => p.partId === 'ceiling-cap')).toMatchObject({
      side: 'front',
      pickable: false,
    })
    await settle(() => useScene.getState().updateNode(zone.id, { ceiling: { regions: [] } }))
    expect(parts().map((p) => p.materialSlot)).not.toContain('region:patch')
    await settle(() =>
      useScene.getState().updateNode(manual.id, {
        regions: [
          {
            ...region,
            id: 'own',
            polygon: [
              [10, 0],
              [11, 0],
              [11, 1],
              [10, 1],
            ],
          },
        ],
      }),
    )
    expect(parts(manual.id).map((p) => p.materialSlot)).toContain('region:own')
    await settle(() => systemViewer.setState({ showCeilingTops: false }))
    expect(parts().some((p) => p.partId === 'ceiling-cap')).toBe(false)
  } finally {
    await dispose()
    systemViewer.setState({ showCeilingTops: previous, ceilingGrids: undefined })
  }
})

test('empty ceiling frames keep mixed children and distinguish level moves from parent-local live poses', async () => {
  registerNode(ceilingRenderDefinition)
  registerNode({ ...itemRenderDefinition, renderer, compiledAsset: undefined })
  const level = LevelNode.parse({ id: 'level_host', height: 3 })
  const host = CeilingNode.parse({
    id: 'ceiling_host',
    parentId: level.id,
    height: 2.5,
    polygon: [],
    children: ['item_legacy'],
  })
  const legacy = ItemNode.parse({
    id: 'item_legacy',
    parentId: host.id,
    position: [2, 0.25, 1],
    asset: {
      id: 'fixture',
      name: 'Fixture',
      src: '/fixture.glb',
      category: 'lighting',
      dimensions: [1, 0.2, 1],
    },
  })
  const { compiler, settle, dispose } = await mount([level, host, legacy], [host.id])
  try {
    const position = () => documentMatrix(legacy.id, true).elements[13]!
    expect(compiler.emptyNodes.has(host.id)).toBe(true)
    expect(sceneRegistry.mounted.get(host.id)?.position.y).toBeCloseTo(2.49)
    expect(sceneRegistry.mounted.get(legacy.id)!.getWorldPosition(new Vector3()).y).toBeCloseTo(
      2.49,
    )
    expect(position()).toBeCloseTo(2.74)
    const pose = { position: [3, 1, 0] as [number, number, number], rotation: 0.6 }
    await settle(() => useLiveTransforms.getState().set(legacy.id, pose))
    expect(position()).toBeCloseTo(1)
    await settle(() => useLiveTransforms.getState().set(legacy.id, { ...pose, hostLocal: true }))
    expect(position()).toBeCloseTo(3.49)
    await settle(() => useLiveTransforms.getState().clear(legacy.id))
    expect(position()).toBeCloseTo(2.74)
    // A live pose on the empty compiled host itself moves its frame.
    const hostX = () => sceneRegistry.mounted.get(host.id)!.getWorldPosition(new Vector3()).x
    const restX = hostX()
    await settle(() =>
      useLiveTransforms.getState().set(host.id, { position: [restX + 1.5, 0, 0], rotation: 0 }),
    )
    expect(hostX()).toBeCloseTo(restX + 1.5)
    await settle(() => useLiveTransforms.getState().clear(host.id))
    expect(hostX()).toBeCloseTo(restX)
    expect(compiler.standIns.size).toBe(0)
  } finally {
    await dispose()
  }
})

for (const [kind, role, paint] of [
  ['slab', 'surface', slabPaint],
  ['column', 'shaft', columnPaint],
  ['ceiling', 'surface', ceilingPaint],
  ['ceiling', 'region:patch', ceilingPaint],
] as const)
  test(`compiled ${kind} preview targets ${role} and releases on cancel and commit`, async () => {
    registerNode(columnRenderDefinition)
    registerNode(slabRenderDefinition)
    registerNode(ceilingRenderDefinition)
    const level = LevelNode.parse({ id: 'level_preview', height: 3 })
    const node = { slab: SlabNode, column: ColumnNode, ceiling: CeilingNode }[kind].parse({
      id: `${kind}_preview`,
      parentId: level.id,
      polygon: square(4),
      regions: [{ id: 'patch', polygon: square(1), finish: 'library:blue' }],
    })
    const { compiler, dispose } = await mount([level, node], [node.id])
    try {
      const root = compiler.standIns.get(node.id)!
      const original = new Map<string, unknown>()
      const changes = () => {
        const roles: string[] = []
        compiler.forEachSource(node.id, ({ slotId, material }) => {
          const key = String(slotId)
          if (!original.has(key)) original.set(key, material)
          if (original.get(key) !== material) roles.push(key)
        })
        return [...new Set(roles)]
      }
      expect(changes()).toEqual([])
      if (kind === 'slab' || role === 'region:patch') {
        const meshes = paintSurfaceMeshes([{ nodeId: node.id, role }], () => root)
        expect(meshes.length).toBeGreaterThan(0)
        for (const mesh of meshes)
          expect(mesh.userData.paintRole ?? mesh.userData.slotId).toBe(role)
        expect(root.children).toHaveLength(0)
      }
      const revision = useScene.document.revision()
      for (const commit of [false, true]) {
        const cleanup = paint.applyPreview({
          root,
          node,
          nodes: useScene.getState().nodes,
          materials: {},
          role,
          materialPreset: undefined,
          material: { preset: 'custom', properties: { color: '#af2372' } },
        })
        expect(changes()).toEqual([role])
        expect(root.children).toHaveLength(0)
        if (commit) cleanup?.commit?.()
        else cleanup?.()
        expect(changes()).toEqual([])
        expect(useScene.document.revision()).toBe(revision)
      }
    } finally {
      await dispose()
    }
  })

async function mixedHosts() {
  registerNode(ceilingRenderDefinition)
  registerNode({ ...itemRenderDefinition, renderer, compiledAsset: undefined })
  const level = LevelNode.parse({ id: 'level_mixed', height: 4 })
  const a = CeilingNode.parse({
    id: 'ceiling_first',
    parentId: level.id,
    height: 2,
    polygon: square(4),
    children: ['item_hosted'],
  })
  const b = CeilingNode.parse({
    id: 'ceiling_second',
    parentId: level.id,
    height: 3,
    polygon: square(4),
  })
  const child = ItemNode.parse({
    id: 'item_hosted',
    parentId: a.id,
    asset: {
      id: 'fixture',
      name: 'Fixture',
      src: '/fixture.glb',
      category: 'lighting',
      dimensions: [1, 0.2, 1],
    },
  })
  return { ...(await mount([level, a, b, child], [a.id, b.id])), a, b, child }
}
test('a mounted fixture follows a transfer between two compiled parents and back', async () => {
  // The canonical editor also emits order hints. Exercise the subscription with just
  // the parent field, as in a document producer with no explicit reorder.
  const document = useScene.document
  const subscribe = document.subscribe.bind(document)
  const subscription = spyOn(document, 'subscribe').mockImplementation((listener) =>
    subscribe((commit) =>
      listener({ ...commit, patch: { ...commit.patch, orderChanges: undefined } }),
    ),
  )
  const { a, b, child, settle, dispose } = await mixedHosts().finally(() =>
    subscription.mockRestore(),
  )
  const height = () => sceneRegistry.mounted.get(child.id)!.getWorldPosition(new Vector3()).y
  try {
    expect(height()).toBeCloseTo(1.99)
    await settle(() => useScene.getState().updateNode(child.id, { parentId: b.id }))
    expect(useScene.document.children(b.id)).toContain(child.id)
    expect(height()).toBeCloseTo(2.99)
    await settle(() => useScene.getState().updateNode(child.id, { parentId: a.id }))
    expect(height()).toBeCloseTo(1.99)
  } finally {
    await dispose()
  }
})
test('idle frames do no host matrix work and a live ceiling still moves its fixture', async () => {
  const { a, child, settle, view, dispose } = await mixedHosts()
  const frame = sceneRegistry.mounted.get(child.id)!.parent!
  const writes = spyOn(frame, 'updateMatrix')
  try {
    await view.advanceFrames(6, 0.016)
    expect(writes).not.toHaveBeenCalled()
    await settle(() => useLiveTransforms.getState().set(a.id, { position: [0, 1, 0], rotation: 0 }))
    expect(frame.position.y).toBeCloseTo(2.99)
    await settle(() => useLiveTransforms.getState().clear(a.id))
    expect(frame.position.y).toBeCloseTo(1.99)
  } finally {
    writes.mockRestore()
    await dispose()
  }
})

test('wall band adoption re-elects support for a column outside the stored slab', async () => {
  registerNode(columnRenderDefinition)
  registerNode(slabRenderDefinition)
  const level = LevelNode.parse({ id: 'level_band' })
  const slab = SlabNode.parse({
    id: 'slab_band',
    parentId: level.id,
    polygon: square(4),
    elevation: 0.4,
    thickness: 0.4,
  })
  const wall = WallNode.parse({
    id: 'wall_band',
    parentId: level.id,
    start: [4, 0],
    end: [4, 4],
    thickness: 0.4,
  })
  const column = ColumnNode.parse({
    id: 'column_band',
    parentId: level.id,
    position: [4.16, 0, 2],
    crossSection: 'square',
    width: 0.2,
    depth: 0.2,
    radius: 0.1,
  })
  level.children = [slab.id, wall.id, column.id]
  const { compiler, settle, dispose } = await mount(
    [level, slab, wall, column],
    [slab.id, column.id],
  )
  const height = () => compiler.standIns.get(column.id)!.position.y
  try {
    expect(height()).toBeCloseTo(0.4)
    await settle(() => useScene.getState().updateNode(wall.id, { start: [6, 0], end: [6, 4] }))
    expect(height()).toBeCloseTo(0)
    await settle(() => useScene.getState().updateNode(wall.id, { start: [4, 0], end: [4, 4] }))
    expect(height()).toBeCloseTo(0.4)
  } finally {
    await dispose()
  }
})
test('unmounting a second viewer leaves the first viewer with its own support grid', async () => {
  registerNode(columnRenderDefinition)
  registerNode(slabRenderDefinition)
  const level = LevelNode.parse({ id: 'level_preview' })
  const slab = SlabNode.parse({
    id: 'slab_preview',
    parentId: level.id,
    polygon: square(4),
    elevation: 0.6,
  })
  const column = ColumnNode.parse({ id: 'column_preview', parentId: level.id, position: [1, 0, 1] })
  const { compiler, settle, dispose } = await mount([level, slab, column], [column.id])
  try {
    const { engine } = await createTestEngine({ paused: true, externalLoop: true })
    const preview = await create(
      <ViewerIsland engine={engine} drivesFrames={false} paused>
        <group />
      </ViewerIsland>,
    )
    await preview.unmount()
    await engine.dispose()
    await settle(() => useScene.getState().updateNode(column.id, { position: [2, 0, 2] }))
    expect(compiler.standIns.get(column.id)!.position.y).toBeCloseTo(0.6)
  } finally {
    await dispose()
  }
})

test('a dirty slab waiting on another build publishes the latest geometry', async () => {
  const gate = Promise.withResolvers<null>()
  registerNode({
    ...itemRenderDefinition,
    compiledAsset: { ...itemRenderDefinition.compiledAsset!, load: () => gate.promise },
  })
  let side = 2
  const geometry = slabRenderDefinition.compiledGeometry!
  registerNode({
    ...slabRenderDefinition,
    compiledGeometry: {
      ...geometry,
      build: (input) =>
        geometry.build({ ...input, node: { ...input.node, polygon: square(side) } }),
    },
  })
  const level = LevelNode.parse({ id: 'level_pending' })
  const slab = SlabNode.parse({ id: 'slab_pending', parentId: level.id, polygon: square(2) })
  const item = ItemNode.parse({
    id: 'item_pending',
    parentId: level.id,
    asset: {
      id: 'test',
      name: 'Asset',
      category: 'misc',
      src: '/pending.glb',
      dimensions: [1, 1, 1],
    },
  })
  useScene.setState({
    nodes: { [level.id]: level, [slab.id]: slab, [item.id]: item },
    rootNodeIds: [level.id],
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const view = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <group />
    </ViewerIsland>,
  )
  try {
    useScene.getState().updateNode(slab.id, { name: 'held' })
    await act(async () => engine.documentCompiler!.flush(Infinity))
    expect(engine.compiler.standIns.has(slab.id)).toBe(false)
    side = 4
    useScene.getState().markDirty(slab.id)
    gate.resolve(null)
    await act(async () => engine.documentCompiler!.settle(() => Promise.resolve()))
    const key = [...engine.compiler.identity.nodes.get(slab.id)!][0]!
    expect(engine.compiler.identity.slots.get(key)!.primitive.part.bounds[3]).toBeCloseTo(4)
  } finally {
    gate.resolve(null)
    await view.unmount()
    await engine.dispose()
  }
})

test('the registered column system highlights just the active compiled part and its axis', async () => {
  registerNode(columnRenderDefinition)
  const level = LevelNode.parse({ id: 'level_inspect' })
  const node = ColumnNode.parse({
    id: 'column_inspect',
    parentId: level.id,
    position: [2, 0, 1],
    baseStyle: 'simple-square',
    capitalStyle: 'simple',
  })
  const { compiler, dispose } = await mount([level, node], [node.id])
  const owner = Symbol()
  const System = (await columnRenderDefinition.system?.module())?.default
  const view = await create(System ? <System /> : <group />)
  try {
    const frame = compiler.standIns.get(node.id)!
    await act(async () => setPartHighlight(owner, node.id, { part: 'base', axis: 'y' }))
    await view.advanceFrames(1, 0.016)
    const overlay = view.scene.instance.getObjectByName('part-inspection')
    expect(overlay).toBeDefined()
    const fills = overlay!.children.filter((child) => child.type === 'Mesh')
    expect(fills.length).toBeGreaterThan(0)
    expect(overlay!.children.filter((child) => child.type === 'LineSegments')).toHaveLength(1)
    expect(overlay!.getWorldPosition(new Vector3()).x).toBeCloseTo(2)
    expect(frame.children).toHaveLength(0)
    const base = compiler.outline(node.id).filter((part) => part.userData.slotId === 'base')
    expect(fills.map((mesh) => (mesh as import('three').Mesh).geometry)).toEqual(
      base.map((mesh) => mesh.geometry),
    )
    await act(async () => clearPartHighlight(owner))
    expect(overlay!.children).toHaveLength(0)
  } finally {
    clearPartHighlight(owner)
    await view.unmount()
    await dispose()
  }
})

test('cancelling the registry mover restores the compiled column with its floor lift', async () => {
  registerNode(columnRenderDefinition)
  registerNode(slabRenderDefinition)
  const level = LevelNode.parse({ id: 'level_cancel' })
  const slab = SlabNode.parse({
    id: 'slab_cancel',
    parentId: level.id,
    polygon: square(4),
    elevation: 0.4,
  })
  const column = ColumnNode.parse({
    id: 'column_cancel',
    parentId: level.id,
    position: [2, 0.2, 2],
  })
  const { compiler, dispose, settle } = await mount([level, slab, column], [slab.id, column.id])
  const mover = await create(<Mover node={column} catalog={false} />)
  try {
    const frame = compiler.standIns.get(column.id)!
    await settle(() =>
      useLiveTransforms.getState().set(column.id, { position: [10, 0, 10], rotation: 0 }),
    )
    expect(frame.position.x).toBe(10)
    await settle(() => emitter.emit('tool:cancel'))
    expect(frame.position.x).toBe(2)
    expect(frame.position.y).toBeCloseTo(0.6)
    expect(frame.getWorldPosition(new Vector3()).y).toBeCloseTo(0.6)
    expect(frame.children).toHaveLength(0)
  } finally {
    await mover.unmount()
    await dispose()
  }
})

test('a fully painted ceiling still updates its cap on a scene surface material edit', async () => {
  registerNode(ceilingRenderDefinition)
  const level = LevelNode.parse({ id: 'level_cap' })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_cap',
    parentId: level.id,
    polygon: square(4),
    height: 3,
    slots: { surface: 'scene:mat_cap' },
    regions: [{ id: 'patch', polygon: square(4), finish: 'library:blue' }],
  })
  const { textures, showCeilingTops } = systemViewer.getState()
  systemViewer.setState({ textures: true, showCeilingTops: true })
  const { compiler, settle, dispose } = await mount([level, ceiling], [ceiling.id])
  try {
    const parts = () =>
      [...compiler.identity.nodes.get(ceiling.id)!].map(
        (key) => compiler.identity.slots.get(key)!.primitive,
      )
    const cap = () => parts().find((p) => p.part.partId === 'ceiling-cap')!.material
    expect(
      parts()
        .map((p) => p.part.materialSlot)
        .sort(),
    ).toEqual(['ceiling-cap', 'region:patch'])
    const material = (color: string) => ({ preset: 'custom' as const, properties: { color } })
    await settle(() =>
      useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.addSceneMaterial({ id: 'mat_cap', name: 'Cap', material: material('#663399') }),
      ),
    )
    const first = cap()
    await settle(() =>
      useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.updateSceneMaterial('mat_cap', { material: material('#cc3366') }),
      ),
    )
    expect(cap()).not.toBe(first)
    expect((cap() as import('three').MeshStandardMaterial).color.getHexString()).toBe('cc3366')
  } finally {
    systemViewer.setState({ textures, showCeilingTops })
    await dispose()
  }
})
