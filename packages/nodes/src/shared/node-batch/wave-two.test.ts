import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  type BatchableConfig,
  ChimneyNode,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  SkylightNode,
  StairNode,
  StairSegmentNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  materialForGeometrySlot,
  notifyNodeGeometryRebuilt,
  SCENE_LAYER,
  useViewer,
} from '@pascal-app/viewer'
import { plainToGroupedGeometry, roofRecipeMetrics } from '@pascal-app/viewer/geometry'
import {
  type BatchedMesh,
  BoxGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
} from 'three'
import { roofPaint } from '../../roof/paint'
import { buildPlainRoofGeometry } from '../../roof/plain-geometry'
import { roofSegmentPaint } from '../../roof-segment/paint'
import { isSlotPaintPreviewActive } from '../slot-paint'
import {
  collectBatchCandidate,
  collectTintedNodes,
  hideBatchedNode,
  revealBatchedNode,
} from './candidates'
import { splitGroupedGeometry } from './grouped'
import { NodeBatchStore } from './store'
import {
  captureChangedNodes,
  resetNodeBatchState,
  runBatchFrame,
  subscribeBatchInteractions,
} from './system'
import type { BatchCandidate } from './types'

test('a grouped source stays drawn when only some of its materials can batch', () => {
  const level = new Group(),
    store = new NodeBatchStore(() => level)
  const shared = new MeshStandardMaterial(),
    unique = new MeshStandardMaterial()
  const geometry = new BoxGeometry()
  const candidates: BatchCandidate[] = [0, 1, 2].map((i) => {
    const mesh = new Mesh(geometry, i === 0 ? [shared, unique] : shared)
    level.add(mesh)
    const entry = {
      nodeId: `source-${i}`,
      levelId: 'level',
      mesh,
      geometry,
      material: shared,
      matrixInLevel: new Matrix4(),
      castShadow: true,
      receiveShadow: true,
    }
    return {
      nodeId: entry.nodeId,
      levelId: 'level',
      entries: i === 0 ? [entry, { ...entry, material: unique }] : [entry],
    }
  })
  // Dropping the source with the unique trim leaves too few bodies to batch.
  expect(store.join(candidates, 3)).toEqual([])
  expect(level.children.every((source) => source.layers.isEnabled(SCENE_LAYER))).toBe(true)
  store.disposeAll()
  geometry.dispose()
  shared.dispose()
  unique.dispose()
})

test('repeated house roofs batch while original grouped sources retain hover, selection and paint identity', () => {
  const level = new Group(),
    store = new NodeBatchStore(() => level),
    candidates: BatchCandidate[] = []
  const before = { ...roofRecipeMetrics }
  let sourceDraws = 0
  for (let i = 0; i < 12; i++) {
    const roof = RoofNode.parse({ id: `roof_repeat${i}` })
    const a = RoofSegmentNode.parse({
      id: `rseg_main${i}`,
      parentId: roof.id,
      width: 8,
      depth: 6,
      pitch: 30,
    })
    const b = RoofSegmentNode.parse({
      id: `rseg_wing${i}`,
      parentId: roof.id,
      width: 5,
      depth: 4,
      position: [3, 0, 1],
      rotation: Math.PI / 2,
      pitch: 30,
    })
    roof.children = [a.id, b.id]
    const result = buildPlainRoofGeometry({
      node: roof,
      deps: {
        nodes: JSON.parse(JSON.stringify({ [roof.id]: roof, [a.id]: a, [b.id]: b })),
        cuts: {},
      },
      detail: 'high',
      depsVersion: 'fixture',
    })
    const materials = result.materialSlots.map((slot) => materialForGeometrySlot(slot))
    const mesh = new Mesh(plainToGroupedGeometry(result), materials)
    mesh.userData = { nodeId: roof.id }
    mesh.position.set(i * 12, 0, 0)
    level.add(mesh)
    mesh.updateWorldMatrix(true, false)
    sourceDraws += mesh.geometry.groups.length
    candidates.push({
      nodeId: roof.id,
      levelId: 'level',
      entries: [...splitGroupedGeometry(mesh.geometry)].map(([index, geometry]) => ({
        nodeId: roof.id,
        levelId: 'level',
        mesh,
        geometry,
        material: materials[index]!,
        matrixInLevel: mesh.matrixWorld.clone(),
        castShadow: true,
        receiveShadow: true,
      })),
    })
  }
  const entries = store.join(candidates, 3)
  expect(entries.length).toBe(candidates.reduce((sum, c) => sum + c.entries.length, 0))
  for (const candidate of candidates) hideBatchedNode(candidate)
  const camera = new PerspectiveCamera(120, 1, 0.1, 1000)
  camera.position.set(60, 30, 60)
  camera.lookAt(60, 0, 0)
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
  expect(draws).toBeLessThanOrEqual(candidates[0]!.entries.length)
  const first = candidates[0]!,
    source = first.entries[0]!.mesh,
    original = source.geometry,
    viewer = useViewer.getState()
  try {
    useViewer.setState({ hoveredId: first.nodeId } as never)
    expect(collectTintedNodes(new Set(candidates.map((c) => c.nodeId))).has(first.nodeId)).toBe(
      true,
    )
    useViewer.setState({
      hoveredId: null,
      selection: { ...viewer.selection, selectedIds: [first.nodeId] },
    } as never)
    expect(collectTintedNodes(new Set([first.nodeId])).has(first.nodeId)).toBe(true)
  } finally {
    useViewer.setState(viewer)
  }
  store.release(first.nodeId)
  revealBatchedNode(first.nodeId)
  expect(source.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(source.geometry).toBe(original)
  expect(source.userData.nodeId).toBe(first.nodeId)
  console.info(
    `House-like roof fixture: ${roofRecipeMetrics.shells - before.shells} shell builds, ${(roofRecipeMetrics.milliseconds - before.milliseconds).toFixed(1)} ms; ${sourceDraws} source group draws -> ${draws} instanced draws`,
  )
  store.disposeAll()
  for (const c of candidates) {
    revealBatchedNode(c.nodeId)
    c.entries[0]!.mesh.geometry.dispose()
  }
})

describe('wave-two batching identity and paint preview', () => {
  let now = 0
  let restoreClock: () => void
  let restoreRegistry: (() => void) | null = null
  let unsubscribe: () => void
  const wakeRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
  const originalViewer = useViewer.getState()
  const originalScene = useScene.getState()
  const geometries: BoxGeometry[] = []
  const materials: MeshStandardMaterial[] = []

  function registerKinds(kinds: Record<string, BatchableConfig>) {
    restoreRegistry ??= nodeRegistry._snapshot()
    for (const [kind, batchable] of Object.entries(kinds)) {
      nodeRegistry._register({ kind, schemaVersion: 1, capabilities: { batchable } } as never)
    }
  }

  function groupedBox(): BoxGeometry {
    const geometry = new BoxGeometry(1, 1, 1)
    geometry.clearGroups()
    geometry.addGroup(0, geometry.index!.count, 0)
    geometry.userData.plainGroups = true
    geometries.push(geometry)
    return geometry
  }

  function makeMaterial(color = '#888888') {
    const material = new MeshStandardMaterial({ color })
    materials.push(material)
    return material
  }

  function settle() {
    runBatchFrame(() => {}, wakeRef)
    now += 400
    runBatchFrame(() => {}, wakeRef)
  }

  beforeEach(() => {
    now = 0
    const clock = spyOn(performance, 'now').mockImplementation(() => now)
    restoreClock = () => clock.mockRestore()
    sceneRegistry.clear()
    useScene.setState({ nodes: {}, dirtyNodes: new Set(), materials: {}, rootNodeIds: [] } as never)
    useViewer.setState({
      selection: { ...originalViewer.selection, selectedIds: [], levelId: null },
      previewSelectedIds: [],
      externalSelectedIds: [],
      hoveredId: null,
      levelMode: 'stacked',
      textures: true,
      shading: 'rendered',
    } as never)
    resetNodeBatchState()
    unsubscribe = subscribeBatchInteractions(() => {})
  })

  afterEach(() => {
    restoreRegistry?.()
    restoreRegistry = null
    unsubscribe()
    useLiveTransforms.getState().clearAll()
    useLiveNodeOverrides.getState().clearAll()
    resetNodeBatchState()
    if (wakeRef.current) clearTimeout(wakeRef.current)
    wakeRef.current = null
    sceneRegistry.clear()
    useScene.setState(originalScene)
    useViewer.setState(originalViewer)
    restoreClock()
    for (const g of geometries.splice(0)) g.dispose()
    for (const m of materials.splice(0)) m.dispose()
  })

  test('defect 1: roof batching excludes grandchild accessories mounted under roof-elements', () => {
    registerKinds({
      roof: { scope: 'level' },
      'roof-segment': { scope: 'level' },
    })
    const level = LevelNode.parse({ id: 'level_d1' })
    const roof = RoofNode.parse({ id: 'roof_d1', parentId: level.id })
    const segment = RoofSegmentNode.parse({ id: 'rseg_d1', parentId: roof.id })
    const chimney = ChimneyNode.parse({
      id: 'chimney_d1',
      parentId: segment.id,
      roofSegmentId: segment.id,
    })
    segment.children = [chimney.id]
    roof.children = [segment.id]
    level.children = [roof.id]
    useScene.setState({
      nodes: {
        [level.id]: level,
        [roof.id]: roof,
        [segment.id]: segment,
        [chimney.id]: chimney,
      },
      rootNodeIds: [level.id],
    } as never)

    const levelRoot = new Group()
    const roofGroup = new Group()
    const mergedRoof = new Mesh(groupedBox(), [makeMaterial()])
    mergedRoof.name = 'merged-roof'
    const roofElements = new Group()
    roofElements.name = 'roof-elements'
    const chimneyGroup = new Group()
    const chimneyMesh = new Mesh(new BoxGeometry(0.5, 1, 0.5), makeMaterial('#aa3333'))
    geometries.push(chimneyMesh.geometry as BoxGeometry)
    chimneyGroup.add(chimneyMesh)
    roofElements.add(chimneyGroup)
    roofGroup.add(mergedRoof, roofElements)
    levelRoot.add(roofGroup)

    sceneRegistry.nodes.set(level.id, levelRoot)
    sceneRegistry.byType.level.add(level.id)
    sceneRegistry.nodes.set(roof.id, roofGroup)
    sceneRegistry.byType.roof.add(roof.id)
    sceneRegistry.nodes.set(chimney.id, chimneyGroup)
    sceneRegistry.byType.chimney.add(chimney.id)

    const candidate = collectBatchCandidate(roof.id)
    expect(candidate).not.toBeNull()
    expect(candidate!.entries.map((entry) => entry.mesh)).toEqual([mergedRoof])
    expect(candidate!.entries.some((entry) => entry.mesh === chimneyMesh)).toBe(false)
  })

  test('defect 2a: hidden stair segments inside segments-wrapper never batch over merged-stair', () => {
    registerKinds({
      stair: { scope: 'level' },
      'stair-segment': { scope: 'level' },
    })
    const level = LevelNode.parse({ id: 'level_d2a' })
    const stair = StairNode.parse({ id: 'stair_d2a', parentId: level.id })
    const segments = [0, 1, 2].map((i) =>
      StairSegmentNode.parse({ id: `sseg_d2a_${i}`, parentId: stair.id }),
    )
    stair.children = segments.map((s) => s.id)
    level.children = [stair.id]
    const nodes: Record<string, AnyNode> = { [level.id]: level, [stair.id]: stair }
    for (const s of segments) nodes[s.id] = s
    useScene.setState({ nodes, rootNodeIds: [level.id] } as never)

    const levelRoot = new Group()
    const stairGroup = new Group()
    const mat = makeMaterial()
    const mergedStair = new Mesh(groupedBox(), [mat, mat])
    mergedStair.name = 'merged-stair'
    const wrapper = new Group()
    wrapper.name = 'segments-wrapper'
    wrapper.visible = false
    stairGroup.add(mergedStair, wrapper)
    levelRoot.add(stairGroup)

    sceneRegistry.nodes.set(level.id, levelRoot)
    sceneRegistry.byType.level.add(level.id)
    sceneRegistry.nodes.set(stair.id, stairGroup)
    sceneRegistry.byType.stair.add(stair.id)

    for (const segment of segments) {
      const segMesh = new Mesh(groupedBox(), [mat, mat])
      wrapper.add(segMesh)
      sceneRegistry.nodes.set(segment.id, segMesh)
      sceneRegistry.byType['stair-segment'].add(segment.id)
      expect(collectBatchCandidate(segment.id)).toBeNull()
    }
  })

  test('defect 2b: child selection and dirty child/accessory marks release batched roofs and stairs', () => {
    registerKinds({
      roof: { scope: 'level' },
      'roof-segment': { scope: 'level' },
      stair: { scope: 'level' },
      'stair-segment': { scope: 'level' },
    })
    const level = LevelNode.parse({ id: 'level_d2b' })
    const levelRoot = new Group()
    sceneRegistry.nodes.set(level.id, levelRoot)
    sceneRegistry.byType.level.add(level.id)

    const nodes: Record<string, AnyNode> = { [level.id]: level }
    const sharedMat = makeMaterial()
    const roofs: {
      roof: RoofNode
      segment: RoofSegmentNode
      skylight: SkylightNode
      mesh: Mesh
    }[] = []
    const stairs: { stair: StairNode; segment: StairSegmentNode; mesh: Mesh }[] = []

    for (let i = 0; i < 3; i++) {
      const roof = RoofNode.parse({ id: `roof_d2b_${i}`, parentId: level.id })
      const segment = RoofSegmentNode.parse({ id: `rseg_d2b_${i}`, parentId: roof.id })
      const skylight = SkylightNode.parse({
        id: `skylight_d2b_${i}`,
        parentId: segment.id,
        roofSegmentId: segment.id,
      })
      segment.children = [skylight.id]
      roof.children = [segment.id]
      nodes[roof.id] = roof
      nodes[segment.id] = segment
      nodes[skylight.id] = skylight

      const roofGroup = new Group()
      const mergedRoof = new Mesh(groupedBox(), [sharedMat])
      mergedRoof.name = 'merged-roof'
      roofGroup.add(mergedRoof)
      levelRoot.add(roofGroup)
      sceneRegistry.nodes.set(roof.id, roofGroup)
      sceneRegistry.byType.roof.add(roof.id)
      roofs.push({ roof, segment, skylight, mesh: mergedRoof })

      const stair = StairNode.parse({ id: `stair_d2b_${i}`, parentId: level.id })
      const sseg = StairSegmentNode.parse({ id: `sseg_d2b_${i}`, parentId: stair.id })
      stair.children = [sseg.id]
      nodes[stair.id] = stair
      nodes[sseg.id] = sseg

      const stairGroup = new Group()
      const mergedStair = new Mesh(groupedBox(), [sharedMat])
      mergedStair.name = 'merged-stair'
      stairGroup.add(mergedStair)
      levelRoot.add(stairGroup)
      sceneRegistry.nodes.set(stair.id, stairGroup)
      sceneRegistry.byType.stair.add(stair.id)
      stairs.push({ stair, segment: sseg, mesh: mergedStair })
    }
    level.children = [...roofs.map((r) => r.roof.id), ...stairs.map((s) => s.stair.id)]
    useScene.setState({ nodes, rootNodeIds: [level.id], dirtyNodes: new Set() } as never)

    // Settle into BatchedMesh so all 3 roofs and 3 stairs are batched (sources off SCENE_LAYER).
    settle()
    expect(roofs[0]!.mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(stairs[0]!.mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)

    // Selecting a single stair-segment releases its parent stair.
    useViewer.setState({
      selection: { ...useViewer.getState().selection, selectedIds: [stairs[0]!.segment.id] },
    } as never)
    expect(collectTintedNodes(new Set([stairs[0]!.stair.id])).has(stairs[0]!.stair.id)).toBe(true)
    runBatchFrame(() => {}, wakeRef)
    expect(stairs[0]!.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)

    // Deselect and re-settle.
    useViewer.setState({
      selection: { ...useViewer.getState().selection, selectedIds: [] },
    } as never)
    settle()
    expect(stairs[0]!.mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)

    // Marking a skylight dirty (move/resize) releases its grandparent batched roof.
    useScene.setState({ dirtyNodes: new Set([roofs[0]!.skylight.id as AnyNodeId]) } as never)
    captureChangedNodes()
    useScene.setState({ dirtyNodes: new Set() } as never)
    runBatchFrame(() => {}, wakeRef)
    expect(roofs[0]!.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)

    // Marking a roof-segment dirty (e.g. framingShown toggle) releases its parent batched roof.
    useScene.setState({ dirtyNodes: new Set([roofs[1]!.segment.id as AnyNodeId]) } as never)
    captureChangedNodes()
    useScene.setState({ dirtyNodes: new Set() } as never)
    runBatchFrame(() => {}, wakeRef)
    expect(roofs[1]!.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)

    // Marking a stair-segment dirty releases its parent batched stair.
    useScene.setState({ dirtyNodes: new Set([stairs[0]!.segment.id as AnyNodeId]) } as never)
    captureChangedNodes()
    useScene.setState({ dirtyNodes: new Set() } as never)
    runBatchFrame(() => {}, wakeRef)
    expect(stairs[0]!.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)

    // A viewer-side sibling roof rebuild (e.g. overlapping sibling clipping) synchronously releases the batched roof.
    expect(roofs[2]!.mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
    notifyNodeGeometryRebuilt(roofs[2]!.roof.id)
    expect(roofs[2]!.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
  })

  test('defect 6: roof and roof-segment paint preview releases batched targets from the batch', () => {
    registerKinds({
      roof: { scope: 'level' },
      'roof-segment': { scope: 'level' },
    })
    const level = LevelNode.parse({ id: 'level_d6' })
    const levelRoot = new Group()
    sceneRegistry.nodes.set(level.id, levelRoot)
    sceneRegistry.byType.level.add(level.id)

    const nodes: Record<string, AnyNode> = { [level.id]: level }
    const sharedMat = makeMaterial('#cccccc')
    const roofs: {
      roof: RoofNode
      group: Group
      mesh: Mesh
      seg: RoofSegmentNode
      segMesh: Mesh
    }[] = []

    for (let i = 0; i < 3; i++) {
      const roof = RoofNode.parse({ id: `roof_d6_${i}`, parentId: level.id })
      const seg = RoofSegmentNode.parse({
        id: `rseg_d6_${i}`,
        parentId: roof.id,
        topMaterialPreset: '#999999',
      })
      roof.children = [seg.id]
      nodes[roof.id] = roof
      nodes[seg.id] = seg

      const group = new Group()
      const merged = new Mesh(groupedBox(), [sharedMat, sharedMat, sharedMat, sharedMat])
      merged.name = 'merged-roof'
      const segMesh = new Mesh(groupedBox(), [sharedMat, sharedMat, sharedMat, sharedMat])
      group.add(merged, segMesh)
      levelRoot.add(group)
      sceneRegistry.nodes.set(roof.id, group)
      sceneRegistry.byType.roof.add(roof.id)
      sceneRegistry.nodes.set(seg.id, segMesh)
      sceneRegistry.byType['roof-segment'].add(seg.id)
      roofs.push({ roof, group, mesh: merged, seg, segMesh })
    }
    level.children = roofs.map((r) => r.roof.id)
    useScene.setState({ nodes, rootNodeIds: [level.id], dirtyNodes: new Set() } as never)

    settle()
    const sibling = roofs[1]!
    expect(sibling.mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(sibling.segMesh.layers.isEnabled(SCENE_LAYER)).toBe(false)

    // Matching-scope preview on a non-hovered batched sibling roof.
    const restoreRoof = roofPaint.applyPreview({
      node: sibling.roof,
      role: 'top',
      root: sibling.group,
      material: { properties: { color: '#ff0000' } },
      materialPreset: undefined,
      nodes: nodes as Record<AnyNodeId, AnyNode>,
      materials: {},
    })
    expect(restoreRoof).not.toBeNull()
    expect(isSlotPaintPreviewActive(sibling.roof.id)).toBe(true)
    expect(sibling.mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
    restoreRoof!()
    expect(isSlotPaintPreviewActive(sibling.roof.id)).toBe(false)

    // Paint preview on a batched painted roof-segment.
    const restoreSeg = roofSegmentPaint.applyPreview({
      node: sibling.seg,
      role: 'top',
      root: sibling.segMesh,
      material: { properties: { color: '#00ff00' } },
      materialPreset: undefined,
      nodes: nodes as Record<AnyNodeId, AnyNode>,
      materials: {},
    })
    expect(restoreSeg).not.toBeNull()
    expect(isSlotPaintPreviewActive(sibling.seg.id)).toBe(true)
    expect(sibling.segMesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
    restoreSeg!()
    expect(isSlotPaintPreviewActive(sibling.seg.id)).toBe(false)
  })

  test('defect 8: degenerate roof placeholder never creates a batch candidate', () => {
    registerKinds({ roof: { scope: 'level' } })
    const level = LevelNode.parse({ id: 'level_d8_batch' })
    const roof = RoofNode.parse({ id: 'roof_d8_batch', parentId: level.id })
    level.children = [roof.id]
    useScene.setState({
      nodes: { [level.id]: level, [roof.id]: roof },
      rootNodeIds: [level.id],
    } as never)

    const empty = buildPlainRoofGeometry({
      node: roof,
      deps: { nodes: { [level.id]: level, [roof.id]: roof } as never, cuts: {} },
      detail: 'high',
      depsVersion: 'test',
    })
    expect(empty.parts).toEqual([])
    const placeholder = plainToGroupedGeometry(empty)
    const levelRoot = new Group()
    const roofGroup = new Group()
    const mat = makeMaterial()
    const merged = new Mesh(placeholder, [mat, mat, mat, mat])
    merged.name = 'merged-roof'
    roofGroup.add(merged)
    levelRoot.add(roofGroup)
    sceneRegistry.nodes.set(level.id, levelRoot)
    sceneRegistry.byType.level.add(level.id)
    sceneRegistry.nodes.set(roof.id, roofGroup)
    sceneRegistry.byType.roof.add(roof.id)

    expect(collectBatchCandidate(roof.id)).toBeNull()
    placeholder.dispose()
  })
})
