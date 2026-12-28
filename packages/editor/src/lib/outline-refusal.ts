import {
  type AnyNode,
  type CanonicalHandleDescriptor,
  defaultI18n as i18n,
  MIN_OUTLINE_AREA,
  type OpeningOutlineProblem,
  type PointHandle,
  polygonProblem,
  type SceneApi,
} from '@pascal-app/core'
import { patchWith } from './node-with'

type Ring = [number, number][]

/** The outline a node, or a patch of one, holds in a field (`polygon`, `holes.0`). */
export const outlineIn = (data: Partial<AnyNode>, field: string): Ring | undefined =>
  field
    .split('.')
    .reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], data) as
    | Ring
    | undefined

type Outline = readonly (readonly [number, number])[]

export const sameOutline = (a: Outline | undefined, b: Outline | undefined) =>
  a === b ||
  (!!a && a.length === b?.length && a.every(([x, z], i) => x === b[i]![0] && z === b[i]![1]))

/** A patch that writes one outline of a field that holds several, over the others as they stand. */
export function withOutline(
  node: AnyNode,
  patch: Partial<AnyNode>,
  field: string,
): Partial<AnyNode> {
  const [key, index] = field.split('.')
  const ring = outlineIn(patch, field)
  if (index === undefined || !ring) return patch
  const outlines = [...((node as unknown as Record<string, Ring[]>)[key!] ?? [])]
  outlines[Number(index)] = ring
  return patchWith(patch, { [key!]: outlines })
}

/**
 * The whole outline that the handles of a node stand on, curves included, in the node's own space;
 * for points that belong to none, the points themselves.
 */
export function outlineOfHandles(
  node: AnyNode,
  handles: readonly CanonicalHandleDescriptor[],
  scene: SceneApi,
  field?: string,
): [number, number, number][] {
  const points = handles.filter(
    (handle): handle is PointHandle => handle.kind === 'point' && !!handle.list,
  )
  const on = points.find(({ outline }) => outline && (!field || outline === field))
  const ring = on?.outline && outlineIn(node, on.outline)
  if (!ring)
    return points
      .filter(({ outline }) => !field || outline === field)
      .map(({ placement }) => [...placement.position(node, scene)] as [number, number, number])
  const height = on.placement.position(node, scene)[1]
  return ring.map(([x, z]) => [x, height, z])
}

/** What a person is told of an outline nothing can be built from. */
export const outlineProblemText = (problem: OpeningOutlineProblem): string =>
  problem === 'crossing'
    ? i18n._({ id: 'node.opening.outline.crossing', message: "Edges can't cross" })
    : i18n._({ id: 'editor.outline.small', message: 'This shape is too small' })

/**
 * Why an outline shaped by its points is not taken, for every kind and both views. One that already
 * was so when it was taken (`before`) can still be edited: one that is too small, made larger. An
 * opening has a larger minimum of its own, which its plan keeps.
 */
export function outlineRefusal(ring: Outline | undefined, before?: Outline): string | null {
  const problem = ring && polygonProblem(ring, MIN_OUTLINE_AREA, before)
  if (!problem) return null
  if (problem === 'crossing' && before && polygonProblem(before, 0) === problem) return null
  return outlineProblemText(problem)
}
