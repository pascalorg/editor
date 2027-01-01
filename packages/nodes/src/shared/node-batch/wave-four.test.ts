import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  CeilingNode,
  ColumnNode,
  DoorNode,
  emitter,
  LevelNode,
  type LiveNodeOverrides,
  nodeRegistry,
  type PaintCapability,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  sceneRegistry,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import {
  clearMaterialCache,
  disposeObject3DResources,
  plainGeometryToObject3D,
  SCENE_LAYER,
} from '@pascal-app/viewer'
import { buildPlainCeilingGeometry, plainPartToOwnedGeometry } from '@pascal-app/viewer/geometry'
import { events, getRootState, type RootStore } from '@react-three/fiber'
import {
  BatchedMesh,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  PerspectiveCamera,
  Raycaster,
  Vector3,
} from 'three'
import { mountWalls } from '../../__tests__/compiled-scene'
import { ceilingPaint } from '../../ceiling/paint'
import { columnPaint } from '../../column/paint'
import { buildPlainColumnGeometry } from '../../column/plain-geometry'
import { doorPaint } from '../../door/paint'
import { builtinPlugin } from '../../index'
import { buildSlabGeometry } from '../../slab/geometry'
import { slabPaint } from '../../slab/paint'
import { resolveSlabGeometryContext } from '../../slab/plain-geometry'
import { wallPaint } from '../../wall/paint'
import { windowPaint } from '../../window/paint'
import { isSlotPaintPreviewActive } from '../slot-paint'
import { projectedBatchDraws } from './__tests__/projected-draws'
import {
  collectBatchCandidate,
  collectTintedNodes,
  hideBatchedNode,
  revealBatchedNode,
} from './candidates'
import { NodeBatchStore } from './store'
import { resetNodeBatchState } from './system'

function countBatchedDraws(objects: Iterable<Object3D>, camera: PerspectiveCamera): number {
  camera.updateMatrixWorld()
  let draws = 0
  for (const object of objects) {
    const batch = object as BatchedMesh & {
      _updateDrawParameters: (...args: unknown[]) => void
      _mergedDrawCount: number
    }
    if (!batch.isBatchedMesh) continue
    batch.perObjectFrustumCulled = false
    batch.updateMatrixWorld()
    batch._updateDrawParameters(camera, batch.geometry, batch.material, 'merged')
    draws += batch._mergedDrawCount
  }
  return draws
}

const cleanup: Array<() => void> = []
let restoreRegistry: (() => void) | null = null

beforeAll(() => {
  restoreRegistry = nodeRegistry._snapshot()
  for (const def of builtinPlugin.nodes ?? []) {
    if (!nodeRegistry.get(def.kind)) nodeRegistry._register(def as AnyNodeDefinition)
  }
})
afterAll(() => restoreRegistry?.())
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
  useLiveNodeOverrides.getState().clearAll()
  useLiveTransforms.getState().clearAll()
  const { doorAnimations, windowAnimations, ...interactive } = useInteractive.getState()
  for (const id of Object.keys(doorAnimations)) interactive.cancelDoorAnimation(id as AnyNodeId)
  for (const id of Object.keys(windowAnimations)) interactive.cancelWindowAnimation(id as AnyNodeId)
  resetNodeBatchState()
  clearMaterialCache()
})

/** Seeds the scene and registers each object under its node; unparented objects join the level. */
function mount(nodes: AnyNode[], objects: Record<string, Object3D>) {
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])) as Record<AnyNodeId, AnyNode>,
  })
  const level = new Group()
  const byId = new Map(nodes.map((n) => [n.id, n]))
  for (const [id, object] of [[nodes[0]!.id, level] as const, ...Object.entries(objects)]) {
    const type = byId.get(id as AnyNodeId)!.type
    if (object !== level && !object.parent) level.add(object)
    sceneRegistry.nodes.set(id as AnyNodeId, object)
    sceneRegistry.byType[type] ??= new Set()
    sceneRegistry.byType[type]!.add(id)
    cleanup.push(() => {
      revealBatchedNode(id)
      sceneRegistry.nodes.delete(id as AnyNodeId)
      sceneRegistry.byType[type]?.delete(id)
      if (object !== level) disposeObject3DResources(object)
    })
  }
  level.updateMatrixWorld(true)
  const store = new NodeBatchStore(() => level)
  cleanup.push(() => store.disposeAll())
  return { level, store }
}

async function compiled(nodes: AnyNode[]) {
  const level = nodes[0]!
  const graph = nodes.map((node) =>
    'children' in node
      ? { ...node, children: nodes.filter((n) => n.parentId === node.id).map((n) => n.id) }
      : node,
  )
  useScene.setState({
    nodes: Object.fromEntries(graph.map((n) => [n.id, n])) as Record<AnyNodeId, AnyNode>,
    rootNodeIds: [level.id],
  })
  const view = await mountWalls(
    nodes
      .filter((n) => n.type === 'wall' || (n.parentId === level.id && n.type === 'window'))
      .map((n) => n.id),
  )
  await view.settle()
  return view
}

function column(node: ColumnNode) {
  const root = new Group()
  root.position.set(...node.position)
  const body = new Group()
  body.name = 'column-body'
  const plain = buildPlainColumnGeometry({ node, deps: {}, detail: 'high', depsVersion: 't' })
  body.add(...plainGeometryToObject3D(plain, node.id).children)
  body.traverse((obj) => obj.layers.enable(SCENE_LAYER))
  root.add(body)
  return root
}

function batchAll(ids: string[], level: Object3D, store: NodeBatchStore) {
  let sourceMeshes = 0
  const candidates = ids.map((id) => {
    const candidate = collectBatchCandidate(id)
    expect(candidate).not.toBeNull()
    sceneRegistry.nodes.get(id as AnyNodeId)!.traverse((obj) => {
      if (obj instanceof Mesh && (obj.material as MeshBasicMaterial).visible) sourceMeshes++
    })
    return candidate!
  })
  const joined = store.join(candidates, 3)
  for (const candidate of candidates) hideBatchedNode(candidate)
  const camera = new PerspectiveCamera(50, 1, 0.1, 100)
  camera.position.set(10, 5, 20)
  camera.lookAt(10, 1, 0)
  const draws = projectedBatchDraws(level.children, camera)
  const sourceIndices = joined.reduce(
    (sum, { geometry }) => sum + (geometry.index?.count ?? geometry.getAttribute('position').count),
    0,
  )
  expect(
    draws.reduce(
      (sum, mesh) => sum + Math.min(mesh.geometry.index!.count, mesh.geometry.drawRange.count),
      0,
    ),
  ).toBe(sourceIndices)
  return { sourceMeshes, joined: joined.length, draws: draws.length }
}

test.each([
  {
    // Doors on walls and on roof segments share one level-scoped batch.
    kind: 'door',
    expected: { sourceMeshes: 40, joined: 40, draws: 4 },
    scene: () => {
      const level = LevelNode.parse({})
      const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [20, 0] })
      const roof = RoofNode.parse({ parentId: level.id, position: [0, 2.8, 0] })
      const segment = RoofSegmentNode.parse({ parentId: roof.id, width: 10, depth: 8 })
      const doors = Array.from({ length: 10 }, (_, i) =>
        i < 8
          ? DoorNode.parse({ parentId: wall.id, position: [2 + i * 2, 1.05, 0] })
          : DoorNode.parse({
              parentId: segment.id,
              roofSegmentId: segment.id,
              position: [-2 + (i - 8) * 4, 1.05, 4],
            }),
      )
      return { nodes: [level, wall, roof, segment, ...doors], items: doors, build: null }
    },
  },
  {
    // Frames and sills of wall- and level-hosted windows join; glass stays transparent.
    kind: 'window',
    expected: { sourceMeshes: 30, joined: 20, draws: 2 },
    scene: () => {
      const level = LevelNode.parse({})
      const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [20, 0] })
      const windows = Array.from({ length: 10 }, (_, i) =>
        WindowNode.parse({
          parentId: i < 6 ? wall.id : level.id,
          position: [2 + (i % 6) * 2.5, i < 6 ? 1.4 : 4.2, 0],
          windowType: 'fixed',
          columnRatios: [1, 1, 1],
          rowRatios: [1, 1],
        }),
      )
      return { nodes: [level, wall, ...windows], items: windows, build: null }
    },
  },
  {
    // Decorated columns merge into base, shaft and capital slots.
    kind: 'column',
    expected: { sourceMeshes: 18, joined: 18, draws: 1 },
    scene: () => {
      const level = LevelNode.parse({})
      const columns = Array.from({ length: 6 }, (_, i) =>
        ColumnNode.parse({
          parentId: level.id,
          position: [i * 3, 0, 0],
          crossSection: 'square',
          baseStyle: 'simple-square',
          capitalStyle: 'simple-slab',
          capitalBandCount: 2,
        }),
      )
      return { nodes: [level, ...columns], items: columns, build: column }
    },
  },
] as const)(
  'repeated $kind nodes collapse into a few batched draws',
  async ({ scene, expected }) => {
    const { nodes, items, build } = scene()
    if (!build) {
      const view = await compiled(nodes)
      try {
        const { identity, pages } = view.engine.compiler
        const slots = items.flatMap((n) =>
          Array.from(identity.nodes.get(n.id)!, (key) => identity.slots.get(key)!),
        )
        const opaque = slots.filter(({ primitive }) => !primitive.material.transparent)
        const joined = opaque.filter(
          (slot) => identity.fromGpu(slot.pageId, slot.instanceId) === slot,
        )
        const draws = new Set(joined.map((slot) => pages.get(slot.pageId)!.mesh))
        const camera = new PerspectiveCamera(50, 1, 0.1, 100)
        camera.position.set(10, 5, 20)
        camera.lookAt(10, 1, 0)
        for (const mesh of draws) expect(mesh).toBeInstanceOf(BatchedMesh)
        const drawCount = countBatchedDraws(draws, camera)
        expect({ sourceMeshes: slots.length, joined: joined.length, draws: drawCount }).toEqual(
          expected,
        )
        if (items[0]?.type === 'window') {
          expect(new Set(opaque.map((slot) => slot.primitive.part.materialSlot)).size).toBe(2)
          expect(slots.filter((slot) => slot.primitive.material.transparent)).toHaveLength(10)
        }
      } finally {
        await view.dispose()
      }
      return
    }
    const objects = Object.fromEntries(
      items.map((n) => [n.id, (build as (n: AnyNode) => Object3D)(n)]),
    )
    const { level, store } = mount(nodes as AnyNode[], objects)
    expect(batchAll(Object.keys(objects), level, store)).toEqual(expected)
  },
)

type Paint = { applyPreview: NonNullable<PaintCapability['applyPreview']> }
const preview = {
  material: { preset: 'custom', properties: { color: '#336699' } } as never,
  materialPreset: undefined,
}

/** Each case mounts one batchable node beside its host and names how it is released. */
const releaseCases: Record<string, () => ReturnType<typeof selfReleasing>> = {
  column: () => {
    const level = LevelNode.parse({})
    const node = ColumnNode.parse({ parentId: level.id })
    const root = column(node)
    mount([level, node], { [node.id]: root })
    return selfReleasing(node, [() => paint(columnPaint, node, 'capital', root)], { height: 3.5 })
  },
  ceiling: () => {
    const level = LevelNode.parse({ height: 2.8 })
    const node = CeilingNode.parse({ parentId: level.id, polygon: square(0, 3), height: 2.8 })
    const plain = buildPlainCeilingGeometry({ node, deps: {}, detail: 'high', depsVersion: 't' })
    const mesh = new Mesh(plainPartToOwnedGeometry(plain.parts[0]!), new MeshBasicMaterial())
    mesh.userData.paintRole = 'surface'
    mesh.layers.enable(SCENE_LAYER)
    mount([level, node], { [node.id]: mesh })
    return selfReleasing(node, [() => paint(ceilingPaint, node, 'surface', mesh)], { height: 3.1 })
  },
  // A base floor plate also previews per room through `room:<zoneId>`.
  slab: () => {
    const level = LevelNode.parse({ height: 2.8 })
    const zone = ZoneNode.parse({ name: 'Room', parentId: level.id, polygon: square(0, 4) })
    const base = { plateRole: 'base', boundary: 'auto' } as const
    const node = SlabNode.parse({ parentId: level.id, polygon: square(0, 4), ...base })
    const nodes = { [level.id]: level, [zone.id]: zone, [node.id]: node } as never
    const root = buildSlabGeometry(node, resolveSlabGeometryContext(node, nodes), 'rendered', false)
    root.traverse((obj) => {
      obj.userData.__fromGeometry = true
      obj.layers.enable(SCENE_LAYER)
    })
    mount([level, zone, node], { [node.id]: root })
    return selfReleasing(
      node,
      [
        () => paint(slabPaint, node, 'surface', root),
        () => paint(slabPaint, node, `room:${zone.id}`, root),
      ],
      { elevation: 0.25 },
    )
  },
}

function square(x: number, size: number) {
  return [0, 1, 1, 0].map((u, i): [number, number] => [x + u * size, i > 1 ? size : 0])
}
function paint(capability: unknown, node: AnyNode, role: string, root: Object3D) {
  return (capability as Paint).applyPreview({ node, role, root, ...preview })
}
function selfReleasing(
  node: AnyNode,
  previews: Array<() => (() => void) | null>,
  patch: LiveNodeOverrides,
) {
  return {
    id: node.id,
    released: () =>
      collectBatchCandidate(node.id) === null ||
      collectTintedNodes(new Set([node.id])).has(node.id),
    previews,
    override: [node.id, patch] as [string, LiveNodeOverrides],
  }
}
test.each(Object.keys(releaseCases))(
  'a batched %s leaves the batch for paint previews, live transforms and overrides, then rejoins',
  (kind) => {
    const { id, released, previews, override } = releaseCases[kind]!()
    expect(released()).toBe(false)
    for (const preview of previews) {
      const restore = preview()
      expect(isSlotPaintPreviewActive(id)).toBe(true)
      expect(released()).toBe(true)
      restore!()
      expect(isSlotPaintPreviewActive(id)).toBe(false)
      expect(released()).toBe(false)
    }
    useLiveTransforms.getState().set(id, { position: [0.5, 0, 0], rotation: 0 })
    expect(released()).toBe(true)
    useLiveTransforms.getState().clearAll()
    useLiveNodeOverrides.getState().set(override[0] as AnyNodeId, override[1])
    expect(released()).toBe(true)
    useLiveNodeOverrides.getState().clearAll()
    expect(released()).toBe(false)
  },
)

async function mountedShell() {
  const level = LevelNode.parse({ height: 2.8 })
  const wall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [7, 0],
    thickness: 0.2,
    top: { target: level.id, feature: 'top', offset: 0 },
  })
  const door = DoorNode.parse({ parentId: wall.id, wallId: wall.id, position: [2, 1.05, 0] })
  const window = WindowNode.parse({
    parentId: wall.id,
    wallId: wall.id,
    position: [5, 1.4, 0],
    windowType: 'casement',
  })
  const view = await compiled([level, wall, door, window])
  const { compiler } = view.engine
  const snapshot = (id: string) => {
    const result: unknown[] = []
    compiler.forEachSource(id, ({ slotId, material, bounds }) =>
      result.push([slotId, material.uuid, bounds.min.toArray(), bounds.max.toArray()]),
    )
    expect(result.length).toBeGreaterThan(0)
    // A retained page keeps its instances while rebuilt peers can move to the
    // end of the node's set. Compare every slot, material and bound independent of packing.
    return result.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  }
  // A promoted part must disappear from its original draw, then return on restore.
  const promoted = (id: string) => {
    const keys = compiler.identity.nodes.get(id)!
    expect(keys.size).toBeGreaterThan(0)
    return Array.from(keys).some((key) => {
      const slot = compiler.identity.slots.get(key)!
      const page = compiler.pages.get(slot.pageId)!
      if (page.mesh instanceof BatchedMesh) return !page.mesh.getVisibleAt(slot.instanceId)
      const range = page.ranges?.get(key)
      return range
        ? page.mesh.geometry
            .index!.array.subarray(range.start, range.start + range.count)
            .every((index) => index === 0)
        : !page.mesh.visible
    })
  }
  return { ...view, level, wall, door, window, snapshot, compiler, promoted }
}

test.each([
  ['door', doorPaint, 'panel'],
  ['window', windowPaint, 'frame'],
  ['wall', wallPaint, 'a'],
] as const)(
  'compiled %s shows paint, moves and wall thickness previews, then restores its draws',
  async (kind, capability, role) => {
    const view = await mountedShell()
    try {
      const node = view[kind]
      const frame = view.compiler.standIns.get(node.id)!
      const state = () => view.snapshot(node.id)
      const before = state()
      expect(view.promoted(node.id)).toBe(false)
      const restore = paint(capability, node, role, frame)
      expect(restore).toBeFunction()
      expect(view.promoted(node.id)).toBe(true)
      expect(state()).not.toEqual(before)
      restore!()
      expect(view.promoted(node.id)).toBe(false)
      expect(state()).toEqual(before)
      useLiveTransforms.getState().set(node.id, { position: [0.5, 0, 0], rotation: 0 })
      await view.settle()
      expect(state()).not.toEqual(before)
      useLiveTransforms.getState().clearAll()
      await view.settle()
      expect(state()).toEqual(before)
      useLiveNodeOverrides.getState().set(view.wall.id, { thickness: 0.35 })
      await view.settle()
      expect(state()).not.toEqual(before)
      useLiveNodeOverrides.getState().clearAll()
      await view.settle()
      expect(state()).toEqual(before)
      if (kind === 'wall') {
        useScene.document.transient.publish('level-drag', {
          overrides: { [view.level.id]: { height: 3.5 } },
        })
        expect(view.compiler.hasTint(node.id)).toBe(true)
        useScene.document.transient.clear('level-drag')
        expect(view.compiler.hasTint(node.id)).toBe(false)
      }
      expect(frame.children).toHaveLength(0)
    } finally {
      useScene.document.transient.clear('level-drag')
      await view.dispose()
    }
  },
)

test.each([
  ['door', doorPaint, 'panel', 'swingAngle'],
  ['window', windowPaint, 'glass', 'operationState'],
] as const)(
  'a compiled %s resolves paint through the cutout and moves only during animation',
  async (kind, capability, slot, field) => {
    const view = await mountedShell()
    const node = view[kind]
    const id = node.id
    const clock = getRootState(view.renderer.scene.instance)!.clock
    const time = spyOn(clock, 'getElapsedTime')
    try {
      const root = sceneRegistry.nodes.get(id)!
      const raycaster = new Raycaster(
        new Vector3(node.position[0], node.position[1], 2),
        new Vector3(0, 0, -1),
      )
      const hit = view.compiler.pick(raycaster)[0]!
      expect(hit.object.name).toBe('cutout')
      expect(
        capability.resolveRole({
          node,
          materialIndex: hit.face?.materialIndex ?? null,
          hitObject: hit.object,
          ray: raycaster.ray,
        }),
      ).toBe(slot)
      const before = view.snapshot(id)
      const animation = { field, from: 0, to: 1, startedAt: 0, durationMs: 300, persist: false }
      const i = useInteractive.getState()
      const start = kind === 'door' ? i.startDoorAnimation : i.startWindowAnimation
      start(id, animation as never)
      time.mockReturnValue(0.15)
      await view.settle()
      expect(view.snapshot(id)).not.toEqual(before)
      expect(view.promoted(id)).toBe(true)
      start(id, { ...animation, from: 0.5, to: 0 } as never)
      // A door moves by at most 100 ms a frame, whatever the frame took.
      for (const seconds of [0.25, 0.35, 0.45]) {
        time.mockReturnValue(seconds)
        await view.settle()
      }
      await view.settle()
      expect(view.snapshot(id)).toEqual(before)
      expect(view.promoted(id)).toBe(false)
      expect(root.children).toHaveLength(0)
    } finally {
      time.mockRestore()
      await view.dispose()
    }
  },
)

test('a pointer on a compiled door reaches its opening with the hit in local coordinates', async () => {
  const view = await mountedShell()
  const { door } = view
  const hits: number[][] = []
  const record = (event: { localPosition: readonly number[]; object?: Object3D }) => {
    if (event.object?.name === 'cutout') hits.push([...event.localPosition])
  }
  emitter.on('door:move', record)
  try {
    const store = (view.renderer.scene.instance as Object3D & { __r3f: { root: RootStore } }).__r3f
      .root
    const manager = events(store)
    store.setState({ events: manager })
    const state = store.getState()
    state.setSize(1000, 1000)
    state.camera.position.set(door.position[0], door.position[1], 4)
    state.camera.lookAt(...door.position)
    state.camera.updateMatrixWorld()
    state.scene.updateMatrixWorld(true)
    manager.handlers!.onPointerMove(
      Object.assign(new Event('pointermove'), {
        offsetX: 500,
        offsetY: 500,
        pointerId: 1,
        button: 0,
      }) as never,
    )
    expect(hits).toHaveLength(1)
    expect(hits[0]![0]).toBeCloseTo(0, 5)
    expect(hits[0]![1]).toBeCloseTo(0, 5)
    expect(hits[0]![2]).toBeCloseTo(0.14, 5)
    expect(view.compiler.standIns.get(door.id)!.children).toHaveLength(0)
  } finally {
    emitter.off('door:move', record)
    await view.dispose()
  }
})
