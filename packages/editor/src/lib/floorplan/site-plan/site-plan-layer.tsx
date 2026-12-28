'use client'

import {
  type AnyNodeId,
  type BuildingNode,
  getDrawnNode,
  useDrawnOverrides,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { FloorplanGeometryRenderer } from '@pascal-app/viewer/ui'
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from 'react'
import { type HeldPress, holdPress } from '../../held-press'
import { clientToPlan } from '../plan-coords'
import { buildSitePlanDrawing } from './build-site-plan-drawing'

/**
 * Site-plan view of the 2D editor.
 *
 * Mounted INSTEAD of `<FloorplanRegistryLayer>` when
 * `useDrawingView().drawingType === 'site-plan'`, inside the same scene `<g>`,
 * so the coordinates it draws in (site metres, origin = the geocoded point,
 * x east, y south) are the ones `clientToPlan` reports back.
 *
 * Everything is recomputed from the scene snapshot on each store change, so
 * the lot line, envelope, footprint and yard dimensions are live.
 */
export function FloorplanSitePlanLayer() {
  // Contributors can read other nodes too. One effective snapshot keeps their
  // previews consistent without writing drag values into the scene.
  const nodes = useScene((s) => s.nodes)
  const liveOverrides = useDrawnOverrides((s) => s.overrides)

  const drawing = useMemo(() => {
    const state = useScene.getState()
    const effectiveNodes = liveOverrides.size ? { ...nodes } : nodes
    for (const id of liveOverrides.keys()) {
      const node = nodes[id as AnyNodeId]
      if (node) effectiveNodes[node.id] = getDrawnNode(node)
    }
    return buildSitePlanDrawing({
      nodes: effectiveNodes,
      rootNodeIds: state.rootNodeIds,
      collections: state.collections,
      materials: state.materials,
      installedPlugins: state.installedPlugins,
    })
  }, [nodes, liveOverrides])

  const held = useRef<HeldPress | null>(null)
  useEffect(() => () => held.current?.cancel('unmount'), [])

  const buildingId = drawing.meta.buildingId

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<SVGGElement>) => {
      if (!buildingId || event.button !== 0) return
      const building = useScene.getState().nodes[buildingId] as BuildingNode | undefined
      if (!building) return
      const startPlan = clientToPlan(event.clientX, event.clientY)
      if (!startPlan) return
      event.preventDefault()
      event.stopPropagation()
      const [x, y, z] = building.position
      let position = building.position
      held.current = holdPress({
        press: event,
        onStart: () => true,
        onMove: ({ clientX, clientY }) => {
          const plan = clientToPlan(clientX, clientY)
          if (!plan) return
          position = [x + plan[0] - startPlan[0], y, z + plan[1] - startPlan[1]]
          useLiveNodeOverrides.getState().set(buildingId, { position })
        },
        onRelease: () => {
          useScene.getState().updateNode(buildingId, { position })
          useLiveNodeOverrides.getState().clear(buildingId)
        },
        onCancel: () => useLiveNodeOverrides.getState().clear(buildingId),
      })
    },
    [buildingId],
  )

  const footprintIndexes = new Set<number>()
  drawing.primitives.forEach((p, i) => {
    const meta = (p as { metadata?: Record<string, unknown> }).metadata
    if (meta?.sitePlan === 'building-footprint') footprintIndexes.add(i)
  })

  return (
    <g data-site-plan="">
      {drawing.primitives.map((geometry, index) =>
        footprintIndexes.has(index) ? null : (
          <FloorplanGeometryRenderer
            geometry={geometry}
            // eslint-disable-next-line react/no-array-index-key -- primitives are positional, rebuilt wholesale each render
            key={`site-plan-${index}`}
          />
        ),
      )}
      {/* Footprint bands live in their own group so the whole building drags
          as one target, writing `building.position` — the same field the 3D
          move tool writes. */}
      <g
        data-site-plan-building=""
        onPointerDown={handlePointerDown}
        style={{ cursor: buildingId ? 'move' : undefined }}
      >
        {drawing.primitives.map((geometry, index) =>
          footprintIndexes.has(index) ? (
            <FloorplanGeometryRenderer
              geometry={geometry}
              // eslint-disable-next-line react/no-array-index-key -- see above
              key={`site-plan-fp-${index}`}
            />
          ) : null,
        )}
      </g>
    </g>
  )
}

export default FloorplanSitePlanLayer
