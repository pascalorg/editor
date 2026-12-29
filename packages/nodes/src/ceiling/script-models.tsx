'use client'

import {
  type AnyNodeId,
  CEILING_DRAW_OFFSET,
  CEILING_SCRIPT_DROP,
  type CeilingNode,
  ceilingSurfaceScript,
  queryNodes,
  resolveCeilingHeight,
  roomCeilingSuppressed,
  sceneRegistry,
  useDrawnTransforms,
  useSceneNodeSelector,
  type ZoneFloorScript,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { createPortal, useFrame } from '@react-three/fiber'
import { useRef, useSyncExternalStore } from 'react'
import type { Group } from 'three'
import { FinishScriptModel } from '../shared/finish-script-model'

/**
 * The finishes scripts built for ceilings, a room's or a ceiling's own, drawn in their level beside
 * the ceilings: a compiled ceiling is packed with others and holds no model loaded into it.
 */
export function CeilingScripts() {
  const ids = useSceneNodeSelector((nodes) =>
    queryNodes<CeilingNode>(nodes, { type: 'ceiling' })
      .filter((ceiling) => ceilingSurfaceScript(ceiling, nodes))
      .map(({ id }) => id)
      .join(' '),
  )
  return ids ? ids.split(' ').map((id) => <CeilingScript id={id as AnyNodeId} key={id} />) : null
}

function CeilingScript({ id }: { id: AnyNodeId }) {
  const ceiling = useSceneNodeSelector((nodes) => nodes[id]) as CeilingNode | undefined
  const script = useSceneNodeSelector((nodes) => ceiling && ceilingSurfaceScript(ceiling, nodes))
  const underside = useSceneNodeSelector((nodes) =>
    ceiling && !roomCeilingSuppressed(ceiling, nodes) ? resolveCeilingHeight(ceiling, nodes) : null,
  )
  const level = useSyncExternalStore(sceneRegistry.onMountChange, () =>
    sceneRegistry.mounted.get(ceiling?.parentId ?? ''),
  )
  if (!ceiling || !script || underside === null || !level) return null
  return createPortal(
    <CeilingScriptModel node={ceiling} script={script} underside={underside} />,
    level,
  )
}

/**
 * A model has two faces where a ceiling shows only its underside: seen from above, in a view that
 * looks into the rooms, it goes as the ceiling does. It also goes with a ceiling hidden by itself.
 */
function CeilingScriptModel({
  node,
  script,
  underside,
}: {
  node: CeilingNode
  script: ZoneFloorScript
  underside: number
}) {
  const ref = useRef<Group>(null)
  const live = useDrawnTransforms((state) => state.get(node.id))?.position
  useFrame(({ camera }) => {
    const group = ref.current
    if (!group) return
    const { wallMode, levelMode, showCeilingTops } = useViewer.getState()
    const opened = !showCeilingTops && (wallMode === 'cutaway' || levelMode === 'solo')
    const visible =
      node.visible !== false &&
      sceneRegistry.nodes.get(node.id)?.visible !== false &&
      !(opened && camera.position.y > group.matrixWorld.elements[13]! + 0.15)
    if (group.visible !== visible) group.visible = visible
  })
  return (
    <group
      name="ceiling-script"
      position={[
        live?.[0] ?? 0,
        underside - CEILING_DRAW_OFFSET - CEILING_SCRIPT_DROP + (live?.[1] ?? 0),
        live?.[2] ?? 0,
      ]}
      ref={ref}
    >
      <FinishScriptModel ownerId={node.id} parentId={node.parentId} script={script} />
    </group>
  )
}
