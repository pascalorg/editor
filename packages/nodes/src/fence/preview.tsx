'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type FenceNode,
  isNativeSlab,
  levelBaseElevationAt,
  liftedManualSlab,
  sampleFenceSpline,
  useScene,
} from '@pascal-app/core'
import { EDITOR_LAYER } from '@pascal-app/editor'
import { createSceneSupportHeightSampler } from '@pascal-app/viewer'
import { useEffect, useMemo } from 'react'
import { BufferGeometry, Vector3 } from 'three'
import { createFenceRailHeightSampler, generateFenceGeometry } from './geometry-parts'
import { resolveFenceLiftElevation } from './lift'

const CURVE_COLOR = '#8381ed'

/** The ground under a curved fence, read once for each point asked about; its start's on a level one. */
function groundUnder(node: FenceNode, nodes: Readonly<Record<AnyNodeId, AnyNode>>) {
  const host = node.surfaceMode === 'selected' && (node.supportSurfaceNodeId ?? node.supportSlabId)
  const sample = createSceneSupportHeightSampler(
    nodes,
    node.parentId as AnyNodeId,
    (host || undefined) as AnyNodeId | undefined,
  )
  const start = sample(node.start[0], node.start[1])
  const known = new Map<string, number>()
  const above = (x: number, z: number) => {
    if (node.surfaceMode === 'level') return 0
    const key = `${x},${z}`
    const height = known.get(key) ?? sample(x, z)
    known.set(key, height)
    return height - start
  }
  return { start, above }
}

/** A fence being drawn, on its storey: one that bends follows what is under it. */
const FencePreview = ({ node, invalid = false }: { node: FenceNode; invalid?: boolean }) => {
  const nodes = useScene((state) => state.nodes)
  const bends = (node.path?.length ?? 0) >= 2
  const ground = useMemo(
    () => (bends && node.parentId ? groundUnder(node, nodes) : null),
    [bends, node, nodes],
  )
  const geometry = useMemo(() => generateFenceGeometry(node, ground?.above), [node, ground])
  useEffect(() => () => geometry.dispose(), [geometry])
  const lift = useMemo(() => {
    if (bends || !node.parentId) return (ground?.start ?? 0) + (node.supportOffset ?? 0)
    const base = levelBaseElevationAt(nodes, node.parentId, node.start[0], node.start[1])
    const resolve = (id: string) => {
      const host = nodes[id as AnyNodeId]
      return isNativeSlab(host) ? liftedManualSlab(nodes, host) : host
    }
    return resolveFenceLiftElevation(node, resolve, base, nodes)
  }, [bends, ground, node, nodes])
  const line = useMemo(() => {
    if (!bends || node.transitionMode !== 'slope') return null
    const railAt = ground && createFenceRailHeightSampler(node, ground.above)
    return new BufferGeometry().setFromPoints(
      sampleFenceSpline(node.path!, undefined, 40).map(
        ({ x, y }) => new Vector3(x, node.height + (railAt?.(x, y) ?? 0), y),
      ),
    )
  }, [bends, ground, node])
  useEffect(() => () => line?.dispose(), [line])

  return (
    <group position-y={lift}>
      <mesh geometry={geometry} layers={EDITOR_LAYER} raycast={() => {}} renderOrder={1}>
        <meshBasicMaterial
          color={invalid ? '#ef4444' : '#ffffff'}
          depthWrite={false}
          opacity={0.45}
          transparent
        />
      </mesh>
      {bends &&
        node.path!.slice(0, -1).map(([x, z], index) => (
          <mesh
            key={index}
            layers={EDITOR_LAYER}
            position={[x, node.height + (ground?.above(x, z) ?? 0), z]}
          >
            <sphereGeometry args={[0.07, 16, 12]} />
            <meshBasicMaterial color={CURVE_COLOR} depthTest={false} />
          </mesh>
        ))}
      {line && (
        // @ts-expect-error - R3F accepts Three line primitives here.
        <line frustumCulled={false} geometry={line} layers={EDITOR_LAYER} renderOrder={2}>
          <lineBasicNodeMaterial
            color={CURVE_COLOR}
            depthTest={false}
            depthWrite={false}
            linewidth={2}
            opacity={0.95}
            transparent
          />
        </line>
      )}
    </group>
  )
}

export default FencePreview
