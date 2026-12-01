import { expect, test } from 'bun:test'
import { CabinetModuleNode, DuctTerminalNode, PipeSegmentNode } from '@pascal-app/core'
import { disposeObject3DResources, SCENE_LAYER, useViewer } from '@pascal-app/viewer'
import { type BatchedMesh, Group, Matrix4, Mesh, PerspectiveCamera } from 'three'
import { buildCabinetGeometry } from '../../cabinet/geometry'
import { buildDuctTerminalGeometry } from '../../duct-terminal/geometry'
import { buildPipeSegmentGeometry } from '../../pipe-segment/geometry'
import { collectTintedNodes, hideBatchedNode, revealBatchedNode } from './candidates'
import { NodeBatchStore } from './store'
import type { BatchCandidate } from './types'

test('repeated MEP and cabinets instance while source identity survives hide and release', () => {
  const level = new Group()
  const store = new NodeBatchStore(() => level)
  const candidates: BatchCandidate[] = []
  const sources: Group[] = []
  for (let i = 0; i < 24; i++) {
    for (const [node, build] of [
      [
        PipeSegmentNode.parse({
          path: [
            [0, 1, 0],
            [2, 1, 0],
          ],
        }),
        buildPipeSegmentGeometry,
      ],
      [DuctTerminalNode.parse({}), buildDuctTerminalGeometry],
      [CabinetModuleNode.parse({}), buildCabinetGeometry],
    ] as const) {
      const source = build(node as never)
      source.position.set(i * 3, 0, -5)
      level.add(source)
      source.updateWorldMatrix(true, true)
      sources.push(source)
      const candidate: BatchCandidate = { nodeId: node.id, levelId: 'level', entries: [] }
      source.traverse((object) => {
        if (
          !(object instanceof Mesh) ||
          Array.isArray(object.material) ||
          object.material.transparent
        )
          return
        candidate.entries.push({
          nodeId: node.id,
          levelId: 'level',
          mesh: object,
          geometry: object.geometry,
          material: object.material,
          castShadow: object.castShadow,
          receiveShadow: object.receiveShadow,
          matrixInLevel: new Matrix4().copy(object.matrixWorld),
        })
      })
      candidates.push(candidate)
    }
  }
  const before = candidates.reduce((count, candidate) => count + candidate.entries.length, 0)
  const joined = store.join(candidates, 1)
  expect(joined.length).toBe(before)
  for (const candidate of candidates) hideBatchedNode(candidate)
  const camera = new PerspectiveCamera(120, 1, 0.1, 500)
  camera.position.set(36, 20, 50)
  camera.lookAt(36, 0, -5)
  camera.updateMatrixWorld()
  let draws = 0
  for (const object of level.children) {
    if (!(object as BatchedMesh).isBatchedMesh) continue
    const batch = object as BatchedMesh & {
      _updateDrawParameters: (
        camera: unknown,
        geometry: unknown,
        material: unknown,
        format: string,
      ) => void
      _mergedDrawCount: number
    }
    batch.perObjectFrustumCulled = false
    batch.updateMatrixWorld()
    batch._updateDrawParameters(camera, batch.geometry, batch.material, 'merged')
    draws += batch._mergedDrawCount
  }
  // Each repeat adds instances, never another geometry run/draw.
  expect(draws).toBeGreaterThan(0)
  expect(draws).toBeLessThanOrEqual(before / 24)
  const viewerState = useViewer.getState()
  const ids = new Set(candidates.map((candidate) => candidate.nodeId))
  try {
    for (const candidate of candidates) {
      useViewer.setState({
        hoveredId: candidate.nodeId,
        selection: { ...viewerState.selection, selectedIds: [] },
      } as never)
      expect([...collectTintedNodes(ids)]).toEqual([candidate.nodeId])
      useViewer.setState({
        hoveredId: null,
        selection: { ...viewerState.selection, selectedIds: [candidate.nodeId] },
      } as never)
      expect([...collectTintedNodes(ids)]).toEqual([candidate.nodeId])
    }
  } finally {
    useViewer.setState(viewerState)
  }
  const candidate = candidates[0]!
  const source = candidate.entries[0]!.mesh
  const identity = { ...source.userData }
  expect(source.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(store.release(candidate.nodeId)).toBe(true)
  revealBatchedNode(candidate.nodeId)
  expect(source.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(source.userData).toEqual(identity)
  expect(source.userData.nodeId).toBe(candidate.nodeId)
  expect(store.has(candidates[1]!.nodeId)).toBe(true)
  console.info(
    `Wave-one fixture: ${before} source draws -> ${draws} instanced draws (${candidates.length} elements)`,
  )
  store.disposeAll()
  for (const candidate of candidates) revealBatchedNode(candidate.nodeId)
  for (const source of sources) disposeObject3DResources(source)
})
