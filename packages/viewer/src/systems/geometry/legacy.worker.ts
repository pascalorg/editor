import '@pascal-app/core/worker-scope'
import {
  type AnyNodeId,
  calculateLevelMiters,
  getOpeningWallPlacement,
  resolveLevelId,
  type WallMiterData,
  type WallNode,
} from '@pascal-app/core'
import {
  createDocumentWorkerHandler,
  type DocumentWorkerMessage,
  geometryTransfers,
  ownedGeometryOutput,
} from '@pascal-app/core/document'
import type { BufferGeometry } from 'three'
import { buildPageWorkerResult, pageTransfers } from '../../engine/compiler/page-worker'
import {
  buildPlainDoorGeometry,
  normalizeDoorNodeForRender,
  resolveDoorGeometryDependencies,
} from '../door/door-recipe'
import { generateExtrudedWall } from '../wall/wall-geometry'
import {
  buildPlainWindowGeometry,
  resolveWindowGeometryDependencies,
} from '../window/window-recipe'
import type {
  GeometryBuffers,
  LegacyWorkerOutput,
  LegacyWorkerRequest,
  OpeningWorkerBuilder,
} from './legacy-worker-protocol'

const builders: Record<string, OpeningWorkerBuilder> = {
  door: buildPlainDoorGeometry as OpeningWorkerBuilder,
  window: buildPlainWindowGeometry as OpeningWorkerBuilder,
}
let revision = ''
const miters = new Map<string, WallMiterData>()
function levelMiters(document: import('@pascal-app/core/document').SceneDocument, levelId: string) {
  const currentRevision = `${document.revision().epoch}:${document.revision().sequence}`
  if (revision !== currentRevision) {
    miters.clear()
    revision = currentRevision
  }
  let data = miters.get(levelId)
  if (!data) {
    data = calculateLevelMiters(
      document
        .children(levelId as AnyNodeId)
        .map((id) => document.get(id))
        .filter((node): node is WallNode => node?.type === 'wall'),
    )
    miters.set(levelId, data)
  }
  return data
}
function pack(geometry: BufferGeometry): GeometryBuffers {
  return {
    attributes: Object.fromEntries(
      Object.entries(geometry.attributes).map(([name, attribute]) => [
        name,
        { array: attribute.array as Float32Array, itemSize: attribute.itemSize },
      ]),
    ),
    indices: geometry.index?.array as Uint16Array | Uint32Array | undefined,
    groups: geometry.groups,
    userData: geometry.userData,
  }
}
const handle = createDocumentWorkerHandler<LegacyWorkerRequest, LegacyWorkerOutput>(
  (document, input) => {
    if (input.kind === 'merge' || input.kind === 'bvh') return buildPageWorkerResult(input)
    const node = document.get(input.nodeId)
    if (!node) throw new Error('Missing geometry node')
    if (input.kind === 'miters') return { miters: levelMiters(document, node.id) }
    if (input.kind === 'prepare-opening') {
      if (node.type !== 'door' && node.type !== 'window') throw new Error('Expected an opening')
      const opening = node.type === 'door' ? normalizeDoorNodeForRender(node) : node
      const nodes = document.view().nodes
      const parent = opening.parentId ? nodes[opening.parentId as AnyNodeId] : undefined
      const placement =
        parent?.type === 'wall' && !opening.roofSegmentId
          ? getOpeningWallPlacement(parent, opening, nodes)
          : { position: opening.position, rotation: opening.rotation }
      const deps =
        opening.type === 'door'
          ? resolveDoorGeometryDependencies(opening, nodes, {
              ...input,
              renderOpeningContent: () => input.renderContent,
            })
          : resolveWindowGeometryDependencies(opening, nodes, input)
      const builder = builders[opening.type]!
      return {
        opening: { placement, deps },
        result: ownedGeometryOutput({
          result: builder({
            node: opening,
            deps: deps as never,
            detail: 'high',
            depsVersion: 'live',
          }),
          dependencies: [],
        }).result,
      }
    }
    if (input.kind === 'opening') {
      const builder = builders[node.type]
      if (!builder) throw new Error('Unsupported opening builder')
      return {
        result: ownedGeometryOutput({
          result: builder({
            node: input.override ?? node,
            deps: input.deps as never,
            detail: 'high',
            depsVersion: 'live',
          }),
          dependencies: [],
        }).result,
      }
    }
    if (node.type !== 'wall') throw new Error('Expected a wall')
    const nodes = document.view().nodes
    const levelId = resolveLevelId(node, nodes)
    const miter = levelMiters(document, levelId)
    const support = input.support
    const geometry = generateExtrudedWall(
      node,
      input.children,
      miter,
      support.elevation,
      support.baseElevation,
      support.baseSegments,
      input.planeTop,
      undefined,
      support.faceDatum,
      input.finish,
      nodes,
      'deferred',
    )
    const collision = generateExtrudedWall(
      node,
      [],
      miter,
      support.elevation,
      support.baseElevation,
      support.baseSegments,
      input.planeTop,
      undefined,
      support.faceDatum,
      undefined,
      nodes,
      'deferred',
    )
    try {
      return { wall: pack(geometry), collision: pack(collision) }
    } finally {
      geometry.dispose()
      collision.dispose()
    }
  },
  (result, transfer) => self.postMessage(result, { transfer }),
  (output) => {
    if (output.result) return geometryTransfers({ result: output.result, dependencies: [] })
    const buffers = [output.wall, output.collision].flatMap((geometry) =>
      geometry
        ? [
            ...Object.values(geometry.attributes).map(
              (attribute) => attribute.array.buffer as ArrayBuffer,
            ),
            ...(geometry.indices ? [geometry.indices.buffer as ArrayBuffer] : []),
          ]
        : [],
    )
    return [...new Set([...pageTransfers(output), ...buffers])]
  },
)
self.onmessage = (event: MessageEvent<DocumentWorkerMessage<LegacyWorkerRequest>>) =>
  handle(event.data)
