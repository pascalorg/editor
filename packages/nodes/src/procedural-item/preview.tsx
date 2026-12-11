import type { ProceduralItemNode } from '@pascal-app/core/procedural-items'
import { useLayoutEffect, useState } from 'react'
import { DoubleSide } from 'three'
import { acquireProceduralGeometry, type BuiltItem, geometrySignature } from './geometry'

const noRaycast = () => {}

export default function ProceduralItemPreview({
  node,
  invalid,
}: {
  node: ProceduralItemNode
  invalid?: boolean
}) {
  const key = geometrySignature(node)
  const [built, setBuilt] = useState<BuiltItem | null>(null)
  // A lease taken during render leaks when React discards that render, so take it on commit.
  // biome-ignore lint/correctness/useExhaustiveDependencies: key is the geometry signature
  useLayoutEffect(() => {
    const lease = acquireProceduralGeometry(node)
    setBuilt(lease.value)
    return lease.release
  }, [key])
  if (!built) return null
  return (
    <group>
      {(built.rest ?? built.batches).map((batch, index) => (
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
