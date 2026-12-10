import { type AnyNode, nodeRegistry, useScene } from '@pascal-app/core'
import { prepareTranslucentPreview, usePreviewObject3D } from '@pascal-app/viewer'

import { EDITOR_LAYER } from '../../../lib/constants'

export function GeometryPreview({ node, invalid }: { node: AnyNode; invalid?: boolean }) {
  const definition = nodeRegistry.get(node.type)
  const object = usePreviewObject3D(() => {
    const document = useScene.document
    const built = definition?.geometry?.(node, {
      resolve: document.get.bind(document) as never,
      children: [],
      siblings: [],
      parent: node.parentId ? (document.get(node.parentId) ?? null) : null,
    })
    if (built)
      prepareTranslucentPreview(built, {
        layer: EDITOR_LAYER,
        opacity: 0.5,
        depthWrite: false,
        tintColor: invalid ? '#ef4444' : undefined,
      })
    return built ?? null
  }, [definition, node, invalid])
  return object ? <primitive object={object} /> : null
}
