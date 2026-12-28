import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  type BatchableConfig,
  ChimneyNode,
  elementBaseKind,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  SkylightNode,
  StairNode,
  StairSegmentNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { notifyNodeGeometryRebuilt, SCENE_LAYER, useViewer } from '@pascal-app/viewer'
import { plainToGroupedGeometry } from '@pascal-app/viewer/geometry'
import {
  BatchedMesh,
  Box3,
  BoxGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  Vector3,
} from 'three'
import { roofPaint } from '../../roof/paint'
import { buildPlainRoofGeometry } from '../../roof/plain-geometry'
import { roofSegmentPaint } from '../../roof-segment/paint'
import { isSlotPaintPreviewActive } from '../slot-paint'
import { collectBatchCandidate, collectTintedNodes } from './candidates'
import { NodeBatchStore } from './store'
import {
  captureChangedNodes,
  resetNodeBatchState,
  runBatchFrame,
  subscribeBatchInteractions,
} from './system'
import type { BatchCandidate } from './types'

let now = 0
let restoreRegistry: () => void
let unsubscribe: () => void
const wakeRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
const originalViewer = useViewer.getState()
const originalScene = useScene.getState()
const material = new MeshStandardMaterial()
const disposables: Array<{ dispose(): void }> = []

beforeEach(() => {
  now = 0
  spyOn(performance, 'now').mockImplementation(() => now)
  restoreRegistry = nodeRegistry._snapshot()
  for (const kind of ['roof', 'roof-segment', 'stair', 'stair-segment']) {
    const batchable: BatchableConfig = { scope: 'level' }
    nodeRegistry._register({
      kind,
      elementBase: true,
      schemaVersion: elementBaseKind(kind)!.version,
      capabilities: { batchable },
    } as never)
  }
  sceneRegistry.clear()
  useViewer.setState({
    selection: { ...originalViewer.selection, selectedIds: [], levelId: null },
    hoveredId: null,
    levelMode: 'stacked',
  } as never)
  resetNodeBatchState()
  unsubscribe = subscribeBatchInteractions(() => {})
})

afterEach(() => {
  restoreRegistry()
  unsubscribe()
  resetNodeBatchState()
  if (wakeRef.current) clearTimeout(wakeRef.current)
  sceneRegistry.clear()
  useScene.setState(originalScene)
  useViewer.setState(originalViewer)
  ;(performance.now as unknown as { mockRestore(): void }).mockRestore()
  for (const item of disposables.splice(0)) item.dispose()
})

function groupedBox(): BoxGeometry {
  const geometry = new BoxGeometry(1, 1, 1)
  geometry.clearGroups()
  geometry.addGroup(0, geometry.index!.count, 0)
  geometry.userData.plainGroups = true
  disposables.push(geometry)
  return geometry
}

/** A merged-roof or merged-stair mesh, the only part of a composite that batches. */
function merged(name: string, slots = 1) {
  const mesh = new Mesh(groupedBox(), Array(slots).fill(material))
  mesh.name = name
  return mesh
}

/** Seeds the scene (level first) and registers `objects[i]` as the object of `nodes[i]`. */
function seed(nodes: AnyNode[], objects: Array<Object3D | undefined>) {
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    rootNodeIds: [nodes[0]!.id],
    dirtyNodes: new Set(),
  } as never)
  // The objects supplied here are the completed meshes for the seeded model.
  for (const node of nodes) useScene.getState().clearDirty(node.id)
  for (const [i, object] of objects.entries()) {
    if (!object) continue
    sceneRegistry.nodes.set(nodes[i]!.id, object)
    sceneRegistry.byType[nodes[i]!.type].add(nodes[i]!.id)
  }
}

function settle() {
  runBatchFrame(() => {}, wakeRef)
  now += 400
  runBatchFrame(() => {}, wakeRef)
}

const drawn = (mesh: Object3D) => mesh.layers.isEnabled(SCENE_LAYER)

test('a grouped source stays drawn when only some of its materials can batch', () => {
  const level = new Group(),
    store = new NodeBatchStore(() => level)
  const unique = new MeshStandardMaterial()
  disposables.push(unique)
  const geometry = groupedBox()
  const candidates: BatchCandidate[] = [0, 1, 2].map((i) => {
    const mesh = new Mesh(geometry, i === 0 ? [material, unique] : material)
    level.add(mesh)
    const shadows = { castShadow: true, receiveShadow: true, matrixInLevel: new Matrix4() }
    const entry = { nodeId: `source-${i}`, levelId: 'level', mesh, geometry, material, ...shadows }
    const entries = i === 0 ? [entry, { ...entry, material: unique }] : [entry]
    return { nodeId: entry.nodeId, levelId: 'level', entries }
  })
  // Dropping the source with the unique trim leaves too few bodies to batch.
  expect(store.join(candidates, 3)).toEqual([])
  expect(level.children.every(drawn)).toBe(true)
  store.disposeAll()
})

test('two of a shape that face opposite ways are each drawn their own way', () => {
  const level = new Group()
  const material = new MeshStandardMaterial()
  disposables.push(material)
  const store = new NodeBatchStore(() => level)
  const chair = new BoxGeometry(0.5, 0.9, 0.1).translate(0.1, 0.45, 0.2)
  const facing = [chair, chair.clone()]
  for (const name of ['position', 'normal']) {
    const { array } = facing[1]!.getAttribute(name)
    for (let i = 0; i < array.length; i++) if (i % 3 !== 1) array[i]! *= -1
  }
  const entries = facing.map((geometry, i) => {
    const mesh = new Mesh(geometry, material)
    level.add(mesh)
    const shadows = { castShadow: true, receiveShadow: true, matrixInLevel: new Matrix4() }
    return { nodeId: `chair-${i}`, levelId: 'level', mesh, geometry, material, ...shadows }
  })
  store.join(
    entries.map((entry) => ({ nodeId: entry.nodeId, levelId: 'level', entries: [entry] })),
    2,
  )
  const batch = level.children.find((one): one is BatchedMesh => one instanceof BatchedMesh)!
  const drawnAt = [0, 1].map((instance) => {
    const box = new Box3()
    batch.getBoundingBoxAt(batch.getGeometryIdAt(instance), box)
    return box.getCenter(new Vector3()).toArray()
  })
  expect(drawnAt[0]![2]).toBeCloseTo(0.2)
  expect(drawnAt[1]![2]).toBeCloseTo(-0.2)
  store.disposeAll()
})

test('roof candidates exclude accessories under roof-elements, hidden stair segments and empty placeholders', () => {
  const level = LevelNode.parse({ id: 'level_d1' })
  const roof = RoofNode.parse({ id: 'roof_d1', parentId: level.id })
  const segment = RoofSegmentNode.parse({ id: 'rseg_d1', parentId: roof.id })
  const chimney = ChimneyNode.parse({ parentId: segment.id, roofSegmentId: segment.id })
  const empty = RoofNode.parse({ id: 'roof_empty', parentId: level.id })
  const stair = StairNode.parse({ id: 'stair_d2a', parentId: level.id })
  const steps = [0, 1].map(() =>
    StairSegmentNode.parse({ parentId: stair.id, containedIn: level.id }),
  )
  segment.children = [chimney.id]
  roof.children = [segment.id]
  stair.children = steps.map((s) => s.id)
  level.children = [roof.id, empty.id, stair.id]

  const roofGroup = new Group()
  const mergedRoof = merged('merged-roof')
  const elements = Object.assign(new Group(), { name: 'roof-elements' })
  const chimneyGroup = new Group().add(new Mesh(groupedBox(), material))
  roofGroup.add(mergedRoof, elements.add(chimneyGroup))
  const placeholder = plainToGroupedGeometry(
    buildPlainRoofGeometry({
      node: empty,
      deps: { nodes: { [level.id]: level, [empty.id]: empty } as never, cuts: {} },
      detail: 'high',
      depsVersion: 'test',
    }),
  )
  disposables.push(placeholder)
  const emptyGroup = new Group().add(new Mesh(placeholder, Array(4).fill(material)))
  emptyGroup.children[0]!.name = 'merged-roof'
  const stairGroup = new Group()
  const wrapper = Object.assign(new Group(), { name: 'segments-wrapper', visible: false })
  stairGroup.add(merged('merged-stair', 2), wrapper)
  const stepMeshes = steps.map(() => wrapper.add(merged('step', 2)).children.at(-1)!)
  const levelRoot = new Group().add(roofGroup, emptyGroup, stairGroup)
  const objects = [
    levelRoot,
    roofGroup,
    undefined,
    chimneyGroup,
    emptyGroup,
    stairGroup,
    ...stepMeshes,
  ]
  seed([level, roof, segment, chimney, empty, stair, ...steps], objects)

  expect(collectBatchCandidate(roof.id)!.entries.map((entry) => entry.mesh)).toEqual([mergedRoof])
  expect(collectBatchCandidate(empty.id)).toBeNull()
  for (const step of steps) expect(collectBatchCandidate(step.id)).toBeNull()
})

test('child selection, dirty children or accessories, paint previews and sibling rebuilds release batched composites', () => {
  const level = LevelNode.parse({ id: 'level_d2b' })
  const levelRoot = new Group()
  const nodes: AnyNode[] = [level]
  const objects: Array<Object3D | undefined> = [levelRoot]
  const roofs = Array.from({ length: 3 }, (_, i) => {
    const roof = RoofNode.parse({ parentId: level.id })
    const segment = RoofSegmentNode.parse({
      parentId: roof.id,
      containedIn: roof.containedIn,
      topMaterialPreset: '#999999',
    })
    const skylight = SkylightNode.parse({ parentId: segment.id, roofSegmentId: segment.id })
    const stair = StairNode.parse({ id: `stair_d2b_${i}`, parentId: level.id })
    const step = StairSegmentNode.parse({ parentId: stair.id, containedIn: level.id })
    segment.children = [skylight.id]
    roof.children = [segment.id]
    stair.children = [step.id]
    const roofGroup = new Group()
    const mesh = merged('merged-roof', 4)
    const segmentMesh = merged('segment', 4)
    const stairMesh = merged('merged-stair')
    levelRoot.add(roofGroup.add(mesh, segmentMesh), new Group().add(stairMesh))
    nodes.push(roof, segment, skylight, stair, step)
    objects.push(roofGroup, segmentMesh, undefined, stairMesh.parent!, undefined)
    return { roof, segment, skylight, stair, step, roofGroup, mesh, segmentMesh, stairMesh }
  })
  level.children = roofs.flatMap((r) => [r.roof.id, r.stair.id])
  seed(nodes, objects)
  settle()
  expect(drawn(roofs[0]!.mesh)).toBe(false)
  expect(drawn(roofs[0]!.stairMesh)).toBe(false)

  // Selecting a stair segment releases its parent stair.
  const select = (ids: string[]) =>
    useViewer.setState({
      selection: { ...useViewer.getState().selection, selectedIds: ids },
    } as never)
  select([roofs[0]!.step.id])
  expect(collectTintedNodes(new Set([roofs[0]!.stair.id])).has(roofs[0]!.stair.id)).toBe(true)
  runBatchFrame(() => {}, wakeRef)
  expect(drawn(roofs[0]!.stairMesh)).toBe(true)
  select([])
  settle()
  expect(drawn(roofs[0]!.stairMesh)).toBe(false)

  // A dirty skylight, roof segment or stair segment releases its batched composite.
  for (const [dirty, mesh] of [
    [roofs[0]!.skylight, roofs[0]!.mesh],
    [roofs[1]!.segment, roofs[1]!.mesh],
    [roofs[0]!.step, roofs[0]!.stairMesh],
  ] as const) {
    useScene.setState({ dirtyNodes: new Set([dirty.id as AnyNodeId]) } as never)
    captureChangedNodes()
    useScene.setState({ dirtyNodes: new Set() } as never)
    runBatchFrame(() => {}, wakeRef)
    expect(drawn(mesh)).toBe(true)
  }

  // A sibling-clipping rebuild in the viewer releases a batched roof synchronously.
  expect(drawn(roofs[2]!.mesh)).toBe(false)
  notifyNodeGeometryRebuilt(roofs[2]!.roof.id)
  expect(drawn(roofs[2]!.mesh)).toBe(true)

  // Roof and roof-segment paint previews release a batched, non-hovered target.
  const sibling = roofs[1]!
  settle()
  for (const [paint, node, root, mesh] of [
    [roofPaint, sibling.roof, sibling.roofGroup, sibling.mesh],
    [roofSegmentPaint, sibling.segment, sibling.segmentMesh, sibling.segmentMesh],
  ] as const) {
    expect(drawn(mesh)).toBe(false)
    const restore = paint.applyPreview({
      node: node as never,
      role: 'top',
      root,
      material: { properties: { color: '#ff0000' } },
      materialPreset: undefined,
      nodes: useScene.getState().nodes,
      materials: {},
    })
    expect(isSlotPaintPreviewActive(node.id)).toBe(true)
    expect(drawn(mesh)).toBe(true)
    restore!()
    expect(isSlotPaintPreviewActive(node.id)).toBe(false)
    settle()
  }
})
