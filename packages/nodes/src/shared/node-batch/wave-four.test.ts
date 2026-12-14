import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  CeilingNode,
  ColumnNode,
  DoorNode,
  LevelNode,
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
import {
  buildPlainCeilingGeometry,
  buildPlainDoorGeometry,
  buildPlainWindowGeometry,
  plainPartToOwnedGeometry,
} from '@pascal-app/viewer/geometry'
import {
  type BatchedMesh,
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  PerspectiveCamera,
  Raycaster,
  Vector3,
} from 'three'
import { ceilingPaint } from '../../ceiling/paint'
import { columnPaint } from '../../column/paint'
import { buildPlainColumnGeometry } from '../../column/plain-geometry'
import { doorPaint } from '../../door/paint'
import { builtinPlugin } from '../../index'
import { buildSlabGeometry } from '../../slab/geometry'
import { slabPaint } from '../../slab/paint'
import { resolveSlabGeometryContext } from '../../slab/plain-geometry'
import { wallPaint } from '../../wall/paint'
import { collectTintedWalls } from '../../wall/wall-batch-system'
import { windowPaint } from '../../window/paint'
import { isSlotPaintPreviewActive } from '../slot-paint'
import {
  collectBatchCandidate,
  collectTintedNodes,
  hideBatchedNode,
  revealBatchedNode,
} from './candidates'
import { NodeBatchStore } from './store'
import { resetNodeBatchState } from './system'

function countBatchedDraws(level: Object3D, camera: PerspectiveCamera): number {
  camera.updateMatrixWorld()
  let draws = 0
  for (const object of level.children) {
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

/** A door or window root as the renderer mounts it: hidden hitbox mesh carrying merged parts. */
const hitbox = (w: number, h: number, d: number) =>
  new Mesh(new BoxGeometry(w, h, d), new MeshBasicMaterial({ visible: false }))
function opening(node: DoorNode | WindowNode) {
  const root = hitbox(node.width, node.height, 0.2)
  root.position.set(...node.position)
  const args = { deps: { wallThickness: 0.2 }, detail: 'high', depsVersion: 't' } as const
  const plain =
    node.type === 'door'
      ? buildPlainDoorGeometry({ node, ...args })
      : buildPlainWindowGeometry({ node, ...args })
  root.add(...plainGeometryToObject3D(plain, node.id).children)
  root.traverse((obj) => obj !== root && obj.layers.enable(SCENE_LAYER))
  // The wall cutout proxy is what a paint ray hits once the batch hides the parts.
  root.add(Object.assign(hitbox(node.width, node.height, 0.25), { name: 'cutout' }))
  return root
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
  const joined = store.join(candidates, 3).length
  for (const candidate of candidates) hideBatchedNode(candidate)
  const camera = new PerspectiveCamera(50, 1, 0.1, 100)
  camera.position.set(10, 5, 20)
  camera.lookAt(10, 1, 0)
  return { sourceMeshes, joined, draws: countBatchedDraws(level, camera) }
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
      return { nodes: [level, wall, roof, segment, ...doors], items: doors, build: opening }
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
      return { nodes: [level, wall, ...windows], items: windows, build: opening }
    },
  },
  {
    // Decorated columns merge into base, shaft and capital slots.
    kind: 'column',
    expected: { sourceMeshes: 18, joined: 18, draws: 3 },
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
] as const)('repeated $kind nodes collapse into a few batched draws', ({ scene, expected }) => {
  const { nodes, items, build } = scene()
  const objects = Object.fromEntries(
    items.map((n) => [n.id, (build as (n: AnyNode) => Object3D)(n)]),
  )
  const { level, store } = mount(nodes as AnyNode[], objects)
  expect(batchAll(Object.keys(objects), level, store)).toEqual(expected)
})

type Paint = { applyPreview: NonNullable<PaintCapability['applyPreview']> }
const preview = {
  material: { preset: 'custom', properties: { color: '#336699' } } as never,
  materialPreset: undefined,
}

/** Each case mounts one batchable node beside its host and names how it is released. */
const releaseCases: Record<string, () => ReturnType<typeof selfReleasing>> = {
  door: () => hostedOpening(DoorNode.parse({ position: [3, 1.05, 0] }), doorPaint, 'panel'),
  window: () => hostedOpening(WindowNode.parse({ position: [3, 1.4, 0] }), windowPaint, 'frame'),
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
  // Walls batch in their own system; a tinted wall is one released from it.
  wall: () => {
    const level = LevelNode.parse({ height: 2.8 })
    const node = WallNode.parse({ parentId: level.id, start: [0, 0], end: [5, 0] })
    const geometry = new BoxGeometry(5, 2.8, 0.2)
    geometry.clearGroups()
    geometry.addGroup(0, geometry.index!.count, 1)
    const mesh = new Mesh(
      geometry,
      [0, 1, 2].map(() => new MeshBasicMaterial()),
    )
    mount([level, node], { [node.id]: mesh })
    return {
      id: node.id,
      released: () => collectTintedWalls(new Set([node.id])).has(node.id),
      previews: [() => paint(wallPaint, node, 'a', mesh)],
      override: [node.id, { thickness: 0.35 }],
    }
  },
}

function square(x: number, size: number) {
  return [0, 1, 1, 0].map((u, i): [number, number] => [x + u * size, i > 1 ? size : 0])
}
function paint(capability: unknown, node: AnyNode, role: string, root: Object3D) {
  return (capability as Paint).applyPreview({ node, role, root, ...preview })
}
function selfReleasing(node: AnyNode, previews: Array<() => (() => void) | null>, patch: object) {
  return {
    id: node.id,
    released: () =>
      collectBatchCandidate(node.id) === null ||
      collectTintedNodes(new Set([node.id])).has(node.id),
    previews,
    override: [node.id, patch] as [string, object],
  }
}
function hostedOpening(draft: DoorNode | WindowNode, capability: unknown, role: string) {
  const level = LevelNode.parse({})
  const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [6, 0] })
  const node = { ...draft, parentId: wall.id } as DoorNode | WindowNode
  wall.children = [node.id]
  const root = opening(node)
  mount([level, wall, node], { [wall.id]: new Group(), [node.id]: root })
  // A drag on the host wall releases its openings too.
  return {
    ...selfReleasing(node, [() => paint(capability, node, role, root)], {}),
    override: [wall.id, { thickness: 0.3 }] as [string, object],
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
    useLiveTransforms.getState().set(id, { position: [0.5, 0, 0] })
    expect(released()).toBe(true)
    useLiveTransforms.getState().clearAll()
    useLiveNodeOverrides.getState().set(override[0] as AnyNodeId, override[1])
    expect(released()).toBe(true)
    useLiveNodeOverrides.getState().clearAll()
    expect(released()).toBe(false)
  },
)

test.each([
  ['door', DoorNode.parse({ position: [3, 1.05, 0] }), doorPaint, 'panel', 'swingAngle'],
  ['window', WindowNode.parse({ position: [3, 1.4, 0] }), windowPaint, 'glass', 'operationState'],
] as const)(
  'a %s resolves its paint slot while draw-hidden by the batch and stays out while animating',
  (kind, node, capability, slot, field) => {
    const { id } = hostedOpening(node, capability, slot)
    const root = sceneRegistry.nodes.get(id as AnyNodeId)!
    hideBatchedNode(collectBatchCandidate(id)!)
    const y = node.position[1]
    const resolved = capability.resolveRole({
      node,
      hit: { object: root.getObjectByName('cutout'), point: new Vector3(3, y, 0.12) } as never,
      ray: new Raycaster(new Vector3(3, y, 2), new Vector3(0, 0, -1)).ray,
      root,
    })
    expect(resolved).toBe(slot)
    revealBatchedNode(id)

    const animation = { field, from: 0, to: 1, startedAt: 0, durationMs: 300, persist: false }
    const i = useInteractive.getState()
    const door = kind === 'door'
    ;(door ? i.startDoorAnimation : i.startWindowAnimation)(id as AnyNodeId, animation as never)
    expect(collectBatchCandidate(id)).toBeNull()
    ;(door ? i.cancelDoorAnimation : i.cancelWindowAnimation)(id as AnyNodeId)
    expect(collectBatchCandidate(id)).not.toBeNull()
  },
)
