'use client'

import { isNativeWall, type LeanToExtensionNode, useScene } from '@pascal-app/core'
import { CursorSphere, EDITOR_LAYER, useDrawingFamilyPreview } from '@pascal-app/editor'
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
  const leg = useDrawingFamilyPreview((s) => s.preview)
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
  const start = leg?.points.at(-1)
  if (!leg || !start || leg.nodes[0]?.id !== node.id) return <primitive object={built} />
  const end = (Math.sign((x - start[0]) * c - (z - start[2]) * s) * node.span) / 2
  return (
    <>
      <primitive object={built} />
      <CursorSphere
        color="#0ea5e9"
        height={node.highEdgeHeight}
        position={[end, 0, 0]}
        showTooltip={false}
      />
      {leg.complete && (
        <mesh
          layers={EDITOR_LAYER}
          position={[end, 0.06, 0]}
          renderOrder={1001}
          rotation={[-Math.PI / 2, 0, 0]}
        >
          <ringGeometry args={[0.13, 0.2, 24]} />
          <meshBasicMaterial color="#22c55e" depthTest={false} side={2} />
        </mesh>
      )}
    </>
  )
}

export default LeanToExtensionPreview
