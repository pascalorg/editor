import {
  computeGutterMitres,
  computeSharedEaveY,
  type GutterNode,
  gutterRunNodes,
  gutterSiblings,
  prescribedLeanToMitres,
  type RoofSegmentNode,
  useDrawnOverrides,
  useDrawnTransforms,
  useSceneNodeSelector,
  withHostLocalTransform,
} from '@pascal-app/core'
import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'

// Subscribe to the actual neighbouring nodes. Pairing them in the selector
// would return new objects on every unrelated scene edit.
function useGutterSiblings(node?: GutterNode, segment?: RoofSegmentNode) {
  const members = useSceneNodeSelector(
    useShallow((nodes) => (node && segment ? gutterRunNodes(node, segment, nodes) : [])),
  )
  // Select patch references before merging, so an unrelated drag never rebuilds the run.
  const overrides = useDrawnOverrides(
    useShallow((state) => members.map(({ id }) => state.overrides.get(id))),
  )
  const transforms = useDrawnTransforms(
    useShallow((state) => members.map(({ id }) => state.transforms.get(id))),
  )
  return useMemo(() => {
    const shown = members.map((member, index) => {
      const override = overrides[index]
      return withHostLocalTransform(
        override ? { ...member, ...override } : member,
        transforms[index],
      )
    })
    return gutterSiblings(shown)
  }, [members, overrides, transforms])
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
