import type { ProceduralItemNode } from '@pascal-app/core/procedural-items'
import { useEffect, useMemo } from 'react'
import { DoubleSide } from 'three'
import { acquireProceduralGeometry } from './geometry'

const noRaycast = () => {}

export default function ProceduralItemPreview({
  node,
  invalid,
}: {
  node: ProceduralItemNode
  invalid?: boolean
}) {
  const { recipe, parameters } = node
  const geometry = useMemo(
    () => acquireProceduralGeometry({ recipe, parameters } as ProceduralItemNode),
    [recipe, parameters],
  )
  useEffect(() => geometry.release, [geometry])
  return (
    <group>
      {(geometry.value.rest ?? geometry.value.batches).map((batch, index) => (
        <mesh
          key={`${batch.slot}:${index}`}
          geometry={batch.geometry}
          raycast={noRaycast}
          dispose={null}
        >
          <meshStandardMaterial
            color={invalid ? '#ef4444' : '#22c55e'}
            transparent
            opacity={0.5}
            depthWrite={false}
            side={DoubleSide}
          />
        </mesh>
      ))}
    </group>
  )
}
