'use client'

import { type AnyNode, type AnyNodeId, sceneRegistry, useScene } from '@pascal-app/core'
import { LocalizedHtml as Html } from '@pascal-app/viewer/ui'
import { createPortal } from '@react-three/fiber'
import { Suspense } from 'react'
import { Matrix4 } from 'three'
import { useHandleReadout } from '../../../store/use-handle-readout'
import { FloorplanNodePreview } from '../../editor-2d/renderers/floorplan-placement-preview-layer'
import { DraftPreview, draftFrame, PlanBands } from '../../tools/families/drawing-family-tool'

const IN_FRAME = new Matrix4()

const PILL =
  'whitespace-nowrap rounded-full border border-border bg-background/95 px-2 py-1 font-mono font-semibold text-[11px] text-foreground shadow-lg backdrop-blur-md'

/** A label set below its point keeps clear of the pointer's own, which is above it. */
const under = (at: readonly [number, number, number]) => at[1] < 0

/** The frame the drag is measured and drawn in: the node's parent's. */
function useParentFrame(nodeId: AnyNodeId | null) {
  const parentId = useScene((state) => (nodeId ? state.nodes[nodeId]?.parentId : null))
  return parentId ? sceneRegistry.nodes.get(parentId as AnyNodeId) : undefined
}

/** What a release would add, in 3D: shown for a grip's drag and for Move alike. */
export function HandleDrafts3D() {
  const { nodeId, drafts } = useHandleReadout()
  const frame = useParentFrame(nodeId)
  if (!frame || drafts.length === 0) return null
  const { nodes } = useScene.getState()
  // What a drafted wall carries stands on that wall; the rest is drafted in the shared frame.
  const added = new Set<string | null>(drafts.map(({ id }) => id))
  const frameOf = (node: AnyNode) =>
    added.has(node.parentId) ? draftFrame(node, drafts, nodes[nodeId!]!.parentId!, nodes) : IN_FRAME
  return createPortal(
    <Suspense fallback={null}>
      {drafts.map((node) => (
        <group key={node.id} matrix={frameOf(node)} matrixAutoUpdate={false}>
          <DraftPreview invalid={false} node={node} />
        </group>
      ))}
    </Suspense>,
    frame,
  )
}

/** The same drafts on the plan of their level. */
export function HandleDraftsPlan() {
  const drafts = useHandleReadout((state) => state.drafts)
  if (drafts.length === 0) return null
  // A wall is a band; an opening in it, or an invisible wall, its own drawing.
  const bands = drafts.filter((node) => 'thickness' in node && 'start' in node)
  return (
    <g data-handle-drafts pointerEvents="none">
      <PlanBands at={(point) => `${point[0]},${point[2]}`} nodes={bands} />
      {drafts
        .filter((node) => !bands.includes(node))
        .map((node) => (
          <FloorplanNodePreview
            contextNodes={drafts as AnyNode[]}
            key={node.id}
            node={node}
            parentNode={drafts.find(({ id }) => id === node.parentId)}
          />
        ))}
    </g>
  )
}

/** The dragged handle's measures in 3D, in the frame of the node's parent. */
export function HandleReadout3D() {
  const { nodeId, items } = useHandleReadout()
  const frame = useParentFrame(nodeId)
  if (!frame || items.length === 0) return null
  return createPortal(
    items.map(({ text, at }, index) => (
      <Html
        center
        key={index}
        position={[at[0], at[1], at[2]]}
        style={{ pointerEvents: 'none', touchAction: 'none' }}
        zIndexRange={[100, 0]}
      >
        <div className={`${PILL} ${under(at) ? 'translate-y-6' : ''}`} data-handle-readout>
          {text}
        </div>
      </Html>
    )),
    frame,
  )
}

/** The same measures on the plan, `toPlan` taking the parent's frame to the drawn level. */
export function HandleReadoutPlan({
  rotationDeg,
  unitsPerPixel,
  toPlan,
}: {
  rotationDeg: number
  unitsPerPixel: number
  toPlan: (nodeId: AnyNodeId, at: readonly [number, number, number]) => readonly [number, number]
}) {
  const { nodeId, items } = useHandleReadout()
  if (!nodeId) return null
  return items.map(({ text, at }, index) => {
    const [x, y] = toPlan(nodeId, at)
    return (
      <g
        key={index}
        pointerEvents="none"
        transform={`translate(${x} ${y}) rotate(${-rotationDeg}) scale(${unitsPerPixel})`}
      >
        <foreignObject
          height={28}
          style={{ overflow: 'visible' }}
          width={160}
          x={-80}
          y={under(at) ? 10 : -36}
        >
          <div className="flex justify-center">
            <div className={PILL} data-handle-readout>
              {text}
            </div>
          </div>
        </foreignObject>
      </g>
    )
  })
}
