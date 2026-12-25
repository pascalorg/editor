'use client'

import {
  type AnyNodeId,
  nodeRegistry,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { createPortal, useFrame, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef } from 'react'
import { BufferGeometry, DoubleSide, Float32BufferAttribute, type Group } from 'three'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import { EDITOR_LAYER } from '../../lib/constants'
import { copyOverlayWorldTransform } from '../../lib/overlay-transform'

const NO_RAYCAST = () => null

const material = new MeshBasicNodeMaterial({
  color: 0xfb_92_3c,
  transparent: true,
  opacity: 0.6,
  side: DoubleSide,
  depthTest: false,
  depthWrite: false,
})

/** Marks the picked part of the selected node (`definition.subTarget`), such as a curtain wall's panel. */
export function SubTargetHighlight() {
  const subId = useViewer((state) => state.selectedSubId)
  const scene = useThree((state) => state.scene)
  const nodeId = subId?.split(/[/#]/)[0] as AnyNodeId | undefined
  return subId && nodeId
    ? createPortal(<Mark key={subId} nodeId={nodeId} subId={subId} />, scene)
    : null
}

function Mark({ nodeId, subId }: { nodeId: AnyNodeId; subId: string }) {
  const node = useScene((state) => state.nodes[nodeId])
  const override = useLiveNodeOverrides((state) => state.overrides.get(nodeId))
  const group = useRef<Group>(null)
  const geometry = useMemo(() => {
    const parts = node && nodeRegistry.forNode(node)?.subTarget
    if (!parts) return null
    const live = override ? { ...node, ...override } : node
    const { nodes } = useScene.getState()
    if (!parts.valid(live as never, subId, nodes)) return null
    const [near, far] = parts.outline(live as never, subId, nodes)
    const vertices: number[] = []
    for (let index = 0; index < near.length - 1; index++)
      for (const point of [
        near[index]!,
        near[index + 1]!,
        far[index]!,
        near[index + 1]!,
        far[index + 1]!,
        far[index]!,
      ])
        vertices.push(...point)
    const mark = new BufferGeometry()
    mark.setAttribute('position', new Float32BufferAttribute(vertices, 3))
    return mark
  }, [node, override, subId])
  useEffect(() => () => geometry?.dispose(), [geometry])
  useFrame(() => {
    const object = sceneRegistry.nodes.get(nodeId)
    if (!group.current) return
    group.current.visible = Boolean(object?.visible)
    if (object) copyOverlayWorldTransform(object, group.current)
  })
  if (!geometry) return null
  return (
    <group ref={group}>
      <mesh
        frustumCulled={false}
        geometry={geometry}
        layers={EDITOR_LAYER}
        material={material}
        name="sub-target-highlight"
        raycast={NO_RAYCAST}
        renderOrder={1004}
      />
    </group>
  )
}
