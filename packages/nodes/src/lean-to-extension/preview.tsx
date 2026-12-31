'use client'

import { isNativeWall, type LeanToExtensionNode, useScene } from '@pascal-app/core'
import { EDITOR_LAYER } from '@pascal-app/editor'
import { useEffect, useMemo } from 'react'
import { leanToExtensionGeometryKey } from './geometry'
import { resolveLeanToParentPose } from './layout'
import {
  buildLeanToExtensionPreviewGeometry,
  disposeLeanToExtensionPreviewGeometry,
} from './preview-geometry'

const LeanToExtensionPreview = ({
  node,
  invalid,
}: {
  node: LeanToExtensionNode
  invalid?: boolean
}) => {
  const shape = leanToExtensionGeometryKey(node)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the shape key excludes the changing pose and ids.
  const built = useMemo(() => {
    const next = buildLeanToExtensionPreviewGeometry(node, invalid)
    next.traverse((object) => {
      object.layers.set(EDITOR_LAYER)
      object.raycast = () => {}
    })
    return next
  }, [invalid, shape])

  useEffect(
    () => () => {
      disposeLeanToExtensionPreviewGeometry(built)
    },
    [built],
  )

  const parent = useScene((s) => (node.parentId ? s.nodes[node.parentId] : undefined))
  const [x, , z] = node.position
  const yaw = node.rotation[1]
  const c = Math.cos(yaw)
  const s = Math.sin(yaw)
  if (isNativeWall(parent)) {
    // The drawing frame uses the chord. The renderer measures the station along the arc.
    const pose = resolveLeanToParentPose(parent, node)
    const dx = pose.position[0] - x
    const dz = pose.position[2] - z
    return (
      <primitive
        object={built}
        position={[dx * c - dz * s, 0, dx * s + dz * c]}
        rotation-y={pose.rotationY - yaw}
      />
    )
  }
  return <primitive object={built} />
}

export default LeanToExtensionPreview
