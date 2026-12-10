import { type BeamNode, beamTopElevation, useScene } from '@pascal-app/core'
import { EDITOR_LAYER } from '@pascal-app/editor'
import { useEffect, useMemo } from 'react'
import { beamBox, buildBeamGeometry } from './geometry'

export default function BeamPreview({ node, invalid }: { node: BeamNode; invalid?: boolean }) {
  const placed = beamBox(node, beamTopElevation(useScene.getState().nodes, node))
  const length = placed?.size[0] ?? 0
  const geometry = useMemo(
    () => (length > 0 ? buildBeamGeometry(node, length) : null),
    [node, length],
  )
  useEffect(() => () => geometry?.dispose(), [geometry])
  return placed && geometry ? (
    <mesh
      layers={EDITOR_LAYER}
      geometry={geometry}
      position={placed.position}
      rotation-y={placed.rotationY}
      raycast={() => {}}
    >
      <meshBasicMaterial
        color={invalid ? '#ef4444' : '#f59e0b'}
        transparent
        opacity={0.5}
        depthWrite={false}
      />
    </mesh>
  ) : null
}
