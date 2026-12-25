import {
  type AnyNode,
  type PlacementDefinition,
  placementHitHost,
  relativeSurfaceFrame,
  surfaceBoundary,
  surfaceCoordinates,
  surfaceFeatures,
  TUNING,
  worldPoses,
} from '@pascal-app/core'
import { frame } from '@pascal-app/core/procedural-items'

type Nodes = Readonly<Record<string, AnyNode>>
type Point = [number, number, number]
export type MemberSurface = { host: AnyNode; feature: string; point: Point; u: number }

/**
 * Some surfaces are read as the bigger one they sit on (a gutter as its roof), but for a kind that
 * names their feature: a downspout goes on the gutter's run itself, wherever that run goes.
 */
export function isMemberSurface(candidate: AnyNode, feature: string, nodes: Nodes): boolean {
  return (
    candidate.visible !== false &&
    surfaceFeatures(candidate, (id) => nodes[id]).includes(feature) &&
    placementHitHost(candidate, [0, 0, 0], nodes, false).host.id !== candidate.id
  )
}

export const memberFeatureOf = (node: AnyNode, definition: PlacementDefinition) =>
  definition.family === 'place-on-surface' ? definition.feature?.(node) : undefined

/**
 * The member nearest a world point, with where along it that is. `across` is how far to its side
 * the point may be: from anywhere on the roof it hangs from, a run is reached straight down.
 */
export function nearestMemberSurface(
  candidates: readonly AnyNode[],
  feature: string,
  world: Point,
  nodes: Nodes,
  across = TUNING.host.member,
): MemberSurface | null {
  const poses = worldPoses(nodes, { explicitParents: true })
  const get = (id: string) => nodes[id]
  let nearest: MemberSurface | null = null
  let reach = Number.POSITIVE_INFINITY
  for (const host of candidates) {
    if (!isMemberSurface(host, feature, nodes)) continue
    const point = relativeSurfaceFrame(
      frame(world),
      poses.pose(host.id) ?? frame([0, 0, 0]),
    ).position
    const at = surfaceCoordinates(host, feature, point, get)
    const ends = surfaceBoundary(host, feature, get).map(
      (end) => surfaceCoordinates(host, feature, end, get).u,
    )
    const u = Math.max(Math.min(...ends), Math.min(Math.max(...ends), at.u))
    if (Math.abs(at.v) > across || Math.abs(at.u - u) > TUNING.host.member) continue
    const distance = Math.hypot(at.u - u, at.v)
    if (distance >= reach) continue
    reach = distance
    nearest = { host, feature, point, u }
  }
  return nearest
}
