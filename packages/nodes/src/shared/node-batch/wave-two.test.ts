import { expect, test } from 'bun:test'
import { RoofNode, RoofSegmentNode } from '@pascal-app/core'
import { materialForGeometrySlot, SCENE_LAYER, useViewer } from '@pascal-app/viewer'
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
import { buildPlainRoofGeometry } from '../../roof/plain-geometry'
import { collectTintedNodes, hideBatchedNode, revealBatchedNode } from './candidates'
import { splitGroupedGeometry } from './grouped'
import { NodeBatchStore } from './store'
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
