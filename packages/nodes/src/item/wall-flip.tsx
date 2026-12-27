import { type AnyNodeId, getWallLocalFaceZ, isNativeWall, useScene } from '@pascal-app/core'

/**
 * R on a wall-mounted item: mount it on its host's other face. On a wall the
 * depth comes from the wall's faces; on a roof wall face or a block face the
 * position is face-local, so the depth mirrors through the face.
 */
export function flipWallItem(nodeId: AnyNodeId) {
  const scene = useScene.getState()
  const item = scene.nodes[nodeId]
  if (item?.type !== 'item') return
  if (item.surfaceBinding && ['a', 'b'].includes(item.surfaceBinding.feature)) {
    scene.updateNode(nodeId, {
      side: item.side === 'back' ? 'front' : 'back',
      surfaceBinding: {
        ...item.surfaceBinding,
        feature: item.surfaceBinding.feature === 'a' ? 'b' : 'a',
      },
    })
    return
  }
  const side = item.side === 'back' ? 'front' : 'back'
  const [rx, ry, rz] = item.rotation
  let depth = -item.position[2]
  if (item.wallId) {
    const wall = scene.nodes[item.wallId as AnyNodeId]
    if (!isNativeWall(wall)) return
    // `wall` items centre in the wall body; `wall-side` items sit on the face.
    depth =
      item.asset.attachTo === 'wall-side'
        ? getWallLocalFaceZ(wall, side === 'front' ? 'a' : 'b')
        : 0
  }
  scene.updateNode(nodeId, {
    side,
    rotation: [rx, ry + Math.PI, rz],
    position: [item.position[0], item.position[1], depth],
  })
}
