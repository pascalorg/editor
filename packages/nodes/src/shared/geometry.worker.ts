import { isElementNode } from '@pascal-app/core'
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
import { buildPlainSlabGeometry } from '../slab/plain-geometry'
import { resolveRecipeDependencies } from './recipe-dependencies'

const handle = createDocumentWorkerHandler<GeometryWorkerRequest, GeometryWorkerOutput>(
  (document, input) => {
    let node = input.override ?? document.get(input.nodeId)
    if (!node) throw new Error('Missing worker geometry node')
    if (node.type === 'slab')
      return ownedGeometryOutput({
        result: buildPlainSlabGeometry({
          node,
          deps: { nodes: document.view().nodes } as never,
          detail: 'high',
          depsVersion: 'live',
        }),
        dependencies: [],
      })
    if (!isElementNode(node)) throw new Error('Unsupported worker geometry')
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
      resolve: <N = AnyNode>(id: AnyNodeId) => document.get(id) as N | undefined,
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
