import { type AnyNode, nodeRegistry, useScene } from '@pascal-app/core'
import { prepareTranslucentPreview, usePreviewObject3D } from '@pascal-app/viewer'

import { EDITOR_LAYER } from '../../../lib/constants'

export function GeometryPreview({ node, invalid }: { node: AnyNode; invalid?: boolean }) {
  const definition = nodeRegistry.get(node.type)
  const object = usePreviewObject3D(() => {
    const document = useScene.document
    let built: ReturnType<NonNullable<NonNullable<typeof definition>['geometry']>> | undefined
    try {
      built = definition?.geometry?.(node, {
        resolve: document.get.bind(document) as never,
        children: [],
        siblings: [],
        parent: node.parentId ? (document.get(node.parentId) ?? null) : null,
      })
    } catch {
      // A draft mid-draw can be a shape its node refuses (a sliver or self-crossing planting
      // outline). Show no body for that frame; throwing here would take down the whole scene.
      return null
    }
    if (built)
      prepareTranslucentPreview(built, {
        layer: EDITOR_LAYER,
        opacity: 0.5,
        depthWrite: false,
        tintColor: invalid ? '#ef4444' : undefined,
      })
    return built ?? null
  }, [definition, node, invalid])
  // Host-chart openings have no geometry until they have a host. Keep their refused
  // footprint visible on the pointed surface, like the other opening previews.
  if (
    invalid &&
    definition?.placement?.family === 'hosted-opening' &&
    (!object || (!('geometry' in object) && !object.children.length))
  ) {
    const width = 'width' in node && typeof node.width === 'number' ? node.width : 1
    const height = 'height' in node && typeof node.height === 'number' ? node.height : 1
    return (
      <mesh position-y={height / 2} layers={EDITOR_LAYER} raycast={() => null}>
        <boxGeometry args={[width, height, 0.1]} />
        <meshBasicMaterial color="#ef4444" transparent opacity={0.5} depthWrite={false} />
      </mesh>
    )
  }
  return object ? <primitive object={object} /> : null
}
