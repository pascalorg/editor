'use client'

import { type BuildingNode, useLiveNode, useRegistry } from '@pascal-app/core'
import { NodeChildren, useNodeEvents } from '@pascal-app/viewer'
import { useRef } from 'react'
import type { Group } from 'three'

export const BuildingRenderer = ({ node: storeNode }: { node: BuildingNode }) => {
  const node = useLiveNode(storeNode)
  const ref = useRef<Group>(null!)

  useRegistry(node.id, node.type, ref)
  const handlers = useNodeEvents(node, 'building')

  return (
    <group
      position={node.position}
      ref={ref}
      rotation={[node.rotation[0], node.rotation[1], node.rotation[2]]}
      visible={node.visible !== false}
      {...handlers}
    >
      <NodeChildren ids={node.children ?? []} />
    </group>
  )
}

export default BuildingRenderer
