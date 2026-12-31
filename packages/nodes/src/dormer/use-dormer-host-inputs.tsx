import { type AnyNode, type AnyNodeId, useDrawnOverrides, useScene } from '@pascal-app/core'
import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { dormerHostInputs } from './host-inputs'

/** What hangs on a roof is listed there too, and says nothing of its shape. */
const reshapes = (override: object | undefined) =>
  Object.keys(override ?? {}).some((field) => field !== 'children')

/** The same nodes as they are shown, and whether something previews a change to one of them. */
export function useDormerHostInputs(segmentId: string | undefined): {
  nodes: AnyNode[]
  previewed: boolean
} {
  // Both stores choose the nodes, so a shed that comes to join or leaves is seen, and an edit to
  // another roof is not.
  const stored = useScene(
    useShallow((state) =>
      dormerHostInputs(state.nodes, segmentId, useDrawnOverrides.getState().overrides),
    ),
  )
  const live = useDrawnOverrides(
    useShallow((state) =>
      dormerHostInputs(useScene.getState().nodes, segmentId, state.overrides).map(({ id }) => {
        const override = state.overrides.get(id as AnyNodeId)
        return reshapes(override) ? override : undefined
      }),
    ),
  )
  return useMemo(() => {
    const { overrides } = useDrawnOverrides.getState()
    return {
      nodes: stored.map((node) => ({ ...node, ...overrides.get(node.id) }) as AnyNode),
      previewed: live.some(Boolean),
    }
  }, [stored, live])
}
