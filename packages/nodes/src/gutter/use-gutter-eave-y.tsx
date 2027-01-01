import {
  computeGutterMitres,
  computeSharedEaveY,
  type GutterNode,
  gutterRunNodes,
  gutterSiblings,
  prescribedLeanToMitres,
  type RoofSegmentNode,
  useScene,
} from '@pascal-app/core'
import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'

// Subscribe to the actual neighbouring nodes. Pairing them in the selector
// would return new objects on every unrelated scene edit.
function useGutterSiblings(node?: GutterNode, segment?: RoofSegmentNode) {
  const members = useScene(
    useShallow(({ nodes }) => (node && segment ? gutterRunNodes(node, segment, nodes) : [])),
  )
  return useMemo(() => gutterSiblings(members), [members])
}

export function useGutterRun(node: GutterNode, segment?: RoofSegmentNode) {
  const siblings = useGutterSiblings(node, segment)
  return useMemo(
    () =>
      segment
        ? {
            mitres: computeGutterMitres(node, segment, siblings),
            sharedEaveY: computeSharedEaveY(node, segment, siblings),
          }
        : { mitres: prescribedLeanToMitres(node), sharedEaveY: undefined },
    [node, segment, siblings],
  )
}

export function useGutterEaveY(node?: GutterNode, segment?: RoofSegmentNode) {
  const siblings = useGutterSiblings(node, segment)
  return useMemo(
    () => (node && segment ? computeSharedEaveY(node, segment, siblings) : undefined),
    [node, segment, siblings],
  )
}
