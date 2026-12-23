import type { AnyNode, AnyNodeId, GeometryContext, HedgeMesh, HedgeNode } from '@pascal-app/core'
import type { GeometryWorkerRequest, SceneDocument } from '@pascal-app/core/document'
import { hedgeGround, recordingGround } from './ground-probe'
import { buildHedge } from './hedge-mesh'

/** What a hedge's build makes that can cross to or from a worker: its arrays and its ground reads. */
export type HedgeArrays = {
  meshes: HedgeMesh[]
  triangles: number
  probe: ReturnType<typeof recordingGround>['probe']
}

/**
 * The costly part of a hedge's build, with no renderer objects, so it runs here or on a worker
 * alike: the same node and scene give the same arrays.
 */
export function buildHedgeArrays(hedge: HedgeNode, ctx?: Partial<GeometryContext>): HedgeArrays {
  const ground = recordingGround(hedgeGround(hedge, ctx))
  const { plan, meshes } = buildHedge(hedge, ground.read)
  return { meshes, triangles: plan.estimate.triangles, probe: ground.probe }
}

/**
 * A hedge's arrays on a worker's replica scene: the hedge as committed, or its live `override`,
 * read in the context the geometry system would hand its build.
 */
export function buildHedgeArraysOn(
  document: SceneDocument,
  { nodeId, override }: GeometryWorkerRequest,
): HedgeArrays {
  const hedge = override ?? document.get(nodeId)
  if (hedge?.type !== 'hedge') throw new Error('Expected a hedge')
  const resolve = <N = AnyNode>(id: AnyNodeId) => document.get(id) as N | undefined
  return buildHedgeArrays(hedge, {
    sceneNodes: document.view().nodes,
    parent: hedge.parentId ? (document.get(hedge.parentId as AnyNodeId) ?? null) : null,
    resolve,
  })
}

/** The buffers a hedge's arrays hand over rather than copy, each once. */
export function hedgeArrayTransfers(arrays: HedgeArrays): Transferable[] {
  const buffers = new Set<ArrayBuffer>()
  for (const mesh of arrays.meshes)
    for (const array of [mesh.position, mesh.normal, mesh.color, mesh.index, mesh.uv])
      if (array) buffers.add(array.buffer as ArrayBuffer)
  return [...buffers]
}
