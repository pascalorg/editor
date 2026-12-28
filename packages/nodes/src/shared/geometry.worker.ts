import { editRecord, isGeneralElement } from '@pascal-app/core'
import '@pascal-app/core/worker-scope'
import {
  createDocumentWorkerHandler,
  type DocumentWorkerMessage,
  type GeometryWorkerOutput,
  type GeometryWorkerRequest,
  geometryTransfers,
  ownedGeometryOutput,
} from '@pascal-app/core/document'
import type { AnyNode, AnyNodeId } from '@pascal-app/core/schema'
import { buildPlainElementGeometry } from '../element/plain-geometry'
import { resolveRecipeDependencies } from './recipe-dependencies'
import { buildStructuralGeometry } from './structural-geometry'

const handle = createDocumentWorkerHandler<GeometryWorkerRequest, GeometryWorkerOutput>(
  (document, input) => {
    const stored = document.retainedView().nodes
    const nodes = input.shown?.length ? editRecord(stored as Record<string, AnyNode>) : stored
    for (const one of input.shown ?? []) (nodes as Record<string, AnyNode>)[one.id] = one
    let node = input.override ?? nodes[input.nodeId]
    if (!node) throw new Error('Missing worker geometry node')
    if (!isGeneralElement(node))
      return ownedGeometryOutput({
        result: buildStructuralGeometry(node, nodes, input.dependencies),
        dependencies: [],
      })
    if (input.rows && node.placements) {
      const placements = node.placements
      node = {
        ...node,
        placements: {
          ...placements,
          rows: input.rows.flatMap((index) =>
            placements.rows[index] ? [placements.rows[index]!] : [],
          ),
        },
      }
    }
    const deps = resolveRecipeDependencies(node, {
      resolve: <N = AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined,
      children: [...document.byParent(node.id)],
      hosted: (id) => document.byHost(id),
    })
    return ownedGeometryOutput({
      result: buildPlainElementGeometry({
        node,
        deps,
        detail: 'high',
        depsVersion: String(document.revision().sequence),
      }),
      dependencies: Object.keys(deps.nodes ?? {}),
    })
  },
  (result, transfer) => self.postMessage(result, { transfer }),
  geometryTransfers,
)
self.onmessage = (event: MessageEvent<DocumentWorkerMessage<GeometryWorkerRequest>>) =>
  handle(event.data)
