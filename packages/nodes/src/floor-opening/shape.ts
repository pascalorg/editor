import {
  type AnyNode,
  type AnyNodeId,
  type CanonicalHandleDescriptor,
  type CeilingNode,
  type FloorOpeningNode,
  openingOutlineProblem,
  openingShape,
  openingShapeCuts,
  openingShapeSides,
  openingStands,
  type PointHandle,
  queryNodes,
  type SceneApi,
  type SlabNode,
  surfaceHoleOwner,
} from '@pascal-app/core'
import { openingElevation, openingRefusal, polygonPointHandles } from '@pascal-app/editor'
import { handleEdit } from '../shared/handle-edit'
import type { Ring } from './floorplan'

type Nodes = Readonly<Record<string, AnyNode>>
type Cuts = ReturnType<typeof openingShapeCuts>

/**
 * The corners, sides and new points of an opening, in both views: taken on the opening itself, or on
 * the hole it makes in `node`. What a release writes is the opening, on every surface it cuts, and
 * nothing when the outline makes no opening or somebody changed it meanwhile.
 */
export function openingShapeHandles<N extends AnyNode>({
  node,
  opening,
  nodes,
  ring,
  height,
  side,
  field,
  ringOf,
  withRing,
}: {
  node: N
  opening: FloorOpeningNode
  /** The scene the handles are made from. */
  nodes: Nodes
  /** The outline as it is shown, in the order its corners started in. */
  ring: Ring
  height: number | ((x: number, z: number) => number)
  side?: FloorOpeningNode['drawnOn']
  /** Where `node` has the outline. */
  field: string
  ringOf: (patch: Partial<N>) => Ring | undefined
  withRing: (node: N, ring: Ring) => N
}): CanonicalHandleDescriptor<N>[] {
  let read: { nodes: Nodes; cuts: Cuts; surfaces: Surface[]; changed: boolean } | null = null
  const before = openingShape(ring)
  const stored = nodes[opening.id]
  const rest = stored?.type === 'floor-opening' ? stored.polygon : undefined
  return polygonPointHandles(withRing(node, ring), field, ring, height, { rest }).map((handle) => {
    if (handle.kind !== 'point') return handle
    const shaped: PointHandle<N> = {
      ...handle,
      ...(handle.list && { list: { ...handle.list, points: ring } }),
      apply: (initial, at, scene, modifiers) =>
        handle.apply(withRing(initial, ring), at, scene, modifiers),
      plan: (_initial, patch, scene) => {
        const next = ringOf(patch)
        if (!next) return null
        const now = scene.nodes()
        if (read?.nodes !== now) {
          const cuts = openingShapeCuts(now, opening.id, side)
          const surfaces = surfacesCut(now, cuts)
          read = {
            nodes: now,
            cuts,
            surfaces: surfaces.filter(({ id }) => id !== node.id),
            changed: !openingStands(nodes, now, opening.id, side),
          }
        }
        const problem = read.changed ? 'changed' : openingOutlineProblem(next, ring)
        // Shown in the order its corners started in; written as openings are stored.
        const to = (polygon: Ring) =>
          read!.cuts.map(({ id, data }) => ({ id, data: { ...data, polygon } }))
        const shape = openingShape(next)
        // A point left in the middle of its side makes no other opening.
        const [x, , z] = handle.placement.position(node, scene)
        const still =
          handle.role === 'add'
            ? next.some((p) => same(p, [x, z]))
            : shape.length === before.length && shape.every((p, i) => same(p, before[i]!))
        return {
          ...handleEdit(still || problem ? [] : to(shape), [], problem && openingRefusal(problem)),
          writes: [
            ...to(next).map(({ id, data }) => [id, data] as const),
            ...read.surfaces.map(({ id, holes, index }) => {
              const cut = holes.map((hole, i) => (i === index ? next : hole))
              return [id, { holes: cut } as Partial<AnyNode>] as const
            }),
          ],
        }
      },
    }
    return shaped
  })
}

type Surface = { id: AnyNodeId; holes: Ring[]; index: number }

/** The floors and ceilings a release cuts by the new shape, which show it while it is in hand. */
function surfacesCut(nodes: Nodes, cuts: Cuts): Surface[] {
  const openings = new Set<string>(cuts.map(({ id }) => id))
  const sides = openingShapeSides(nodes, cuts)
  return queryNodes(nodes, { type: ['slab', 'ceiling'] }).flatMap((found) => {
    const node = found as SlabNode | CeilingNode
    const side = node.type === 'ceiling' ? 'ceiling' : 'floor'
    if (!sides.some(({ levelId, surface }) => levelId === node.parentId && surface === side))
      return []
    const index = node.holes.findIndex((_, i) =>
      openings.has(surfaceHoleOwner(nodes, node, i)?.opening?.id ?? ''),
    )
    return index < 0 ? [] : [{ id: node.id as AnyNodeId, holes: node.holes as Ring[], index }]
  })
}

const same = (a: readonly [number, number], b: readonly [number, number]) =>
  a[0] === b[0] && a[1] === b[1]

/** The handles of a selected opening, whoever cut it. */
export function floorOpeningHandles(
  node: FloorOpeningNode,
  scene?: SceneApi,
): CanonicalHandleDescriptor<FloorOpeningNode>[] {
  const nodes = scene?.nodes?.()
  if (!nodes) return []
  return openingShapeHandles({
    node,
    opening: node,
    nodes,
    ring: node.polygon,
    height: openingElevation(nodes, node),
    field: 'polygon',
    ringOf: (patch) => patch.polygon,
    withRing: (at, polygon) => ({ ...at, polygon }),
  }).map((handle) => (handle.kind === 'point' ? { ...handle, portal: 'host' } : handle))
}
