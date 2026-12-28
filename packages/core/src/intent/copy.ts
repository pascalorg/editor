import { roofBehavior } from '../node-behaviors/roof-relations'
import { IDENTITY_FRAME, transformPoint } from '../procedural-items/spatial'
import { worldPoses } from '../procedural-items/world-pose'
import { spatialAncestry, spatialOwner } from '../registry/element-host'
import { indexedNodeRecord } from '../runtime/node-queries'
import { isElementNode, isElementType } from '../schema/element-classes'
import type { AnyNode } from '../schema/types'
import { ownsVerticalExtent, retargetCirculationCopy } from '../systems/circulation'
import { bindingEntries, boundTop, hasElementDatums, supportsIntent } from './bindings'
import { axisAlong, axisDatum, axisOffset, MIN_AXIS_SINE } from './datums'
import type { IntentGet } from './derived'
import { freezeBindings, hasBuildingBase } from './resolver'
import { surfaceCoordinates } from './surface-charts'
import { resolveNodeSurfacePose, resolveSurfacePose } from './surface-placement'
import { relativeSurfaceFrame } from './surfaces'
import { lostTopTarget } from './top-fact'
import { topFollowOf } from './top-follow'

/** Place an owned copy through its authored bindings so resolution preserves the move. */
export function positionCopiedNode(
  node: AnyNode,
  position: readonly [number, number, number],
  get: IntentGet,
): void {
  if (isElementType(node)) return
  if (supportsIntent(node)) {
    if ('surfaceBinding' in node && node.surfaceBinding) {
      const binding = node.surfaceBinding
      const host = get(binding.target)
      try {
        if (!host) throw new Error('Missing surface host')
        const nodes = indexedNodeRecord(
          get,
          () => [],
          () => [],
        )
        const poses = worldPoses(nodes, { explicitParents: true, builtinOnly: true })
        const parent = node.parentId
          ? (poses.pose(node.parentId) ?? IDENTITY_FRAME)
          : IDENTITY_FRAME
        const on = (at: readonly [number, number, number]) =>
          surfaceCoordinates(
            host,
            binding.feature,
            relativeSurfaceFrame(
              { ...IDENTITY_FRAME, position: transformPoint(parent, [...at]) },
              poses.pose(host.id) ?? IDENTITY_FRAME,
            ).position,
            get,
          )
        const at = on(position)
        const to = { ...binding, ...at }
        // How far its kind seats it off the point it is bound to is no part of its place there.
        const seated = on(resolveNodeSurfacePose(node, to, node.parentId, nodes).position)
        const bound = on(resolveSurfacePose(to, node.parentId, nodes).position)
        const along = 'position' in node && Math.abs(at.offset - on(node.position).offset) < 1e-9
        node.surfaceBinding = {
          ...to,
          u: at.u - seated.u + bound.u,
          v: at.v - seated.v + bound.v,
          offset: along ? binding.offset : at.offset - seated.offset + bound.offset,
        }
      } catch {
        const frozen = freezeBindings(
          { ...node, position: [...position] } as AnyNode,
          new Set([binding.target]),
          get,
        )
        if (frozen) {
          Object.assign(node, frozen.data)
          for (const field of frozen.removeFields ?? [])
            delete (node as unknown as Record<string, unknown>)[field]
          if ('position' in node) position = node.position
        }
      }
    }
    if (hasElementDatums(node) && !ownsVerticalExtent(node) && node.base && 'position' in node)
      node.base = { ...node.base, offset: node.base.offset + position[1] - node.position[1] }
    const plan = 'planBinding' in node ? node.planBinding : undefined
    if (plan && 'planBinding' in node) {
      try {
        const primary = axisDatum(get(plan.primary.target))
        const secondary = plan.secondary ? axisDatum(get(plan.secondary.target)) : undefined
        if (
          secondary &&
          Math.abs(primary.n[0] * secondary.n[1] - primary.n[1] * secondary.n[0]) < MIN_AXIS_SINE
        ) {
          delete node.planBinding
        } else {
          // Project against the destination axes: a copied axis may itself have moved.
          node.planBinding = {
            primary: { ...plan.primary, offset: axisOffset(primary, position) },
            ...(secondary && plan.secondary
              ? { secondary: { ...plan.secondary, offset: axisOffset(secondary, position) } }
              : { along: axisAlong(primary, position) }),
          }
        }
      } catch {
        // An unavailable or degenerate datum cannot express the requested placement.
        delete node.planBinding
      }
    }
  }
  ;(node as AnyNode & { position: [number, number, number] }).position = [...position]
  if (node.parentId && get(node.parentId))
    Object.assign(node, roofBehavior(node)?.project(node, get(node.parentId), get))
}

/** Mutates an owned copy only. A missing building never proves that an external target is local. */
export function remapCopiedBindings(
  node: AnyNode,
  ids: ReadonlyMap<string, string>,
  destinationBuilding: string | null,
  get: IntentGet,
): void {
  const inDestination = (target: AnyNode | undefined) =>
    !!destinationBuilding && spatialAncestry(get, target).building === destinationBuilding
  if ('showOnLevels' in node && node.showOnLevels) {
    const levels = node.showOnLevels
      .map((id) => (ids.get(id) ?? id) as typeof id)
      .filter((id) => inDestination(spatialOwner(get(id), 'storey')))
    // An empty list means hidden on every storey; keep it hidden. Only a list that lost
    // every level to the copy falls back to showing on the destination building's levels.
    if (levels.length || node.showOnLevels.length === 0) node.showOnLevels = levels
    else delete node.showOnLevels
  }
  const internal = new Set(ids.values())
  if (ownsVerticalExtent(node) && !internal.has(node.parentId ?? ''))
    retargetCirculationCopy(node, get)
  const element = isElementNode(node) && !ownsVerticalExtent(node)
  const base = element && spatialOwner(get(node.containedIn ?? ''), 'storey')
  if (element && !base && !hasBuildingBase(node, get)) delete node.base
  const lost = new Set<string>()
  for (const { path, binding } of bindingEntries(node)) {
    binding.target = path === 'base' && base ? base.id : (ids.get(binding.target) ?? binding.target)
    if (internal.has(binding.target) || (path === 'top' && topFollowOf(node))) continue
    if (!inDestination(get(binding.target))) lost.add(binding.target)
  }
  const patch = freezeBindings(node, lost, get)
  if (patch) {
    Object.assign(node, patch.data)
    for (const field of patch.removeFields ?? [])
      delete (node as unknown as Record<string, unknown>)[field]
  }
}

/** Test the finished copy, but release at the height shown at its source. */
export function settleCopiedTop(
  node: AnyNode,
  source: AnyNode,
  get: IntentGet,
  graph: (building: string) => Readonly<Record<string, AnyNode>>,
) {
  const link = boundTop(node)
  const follow = link && topFollowOf(node)
  if (!follow) return
  const building = spatialAncestry(get, node).building
  if (
    building &&
    spatialAncestry(get, get(link.target)).building === building &&
    !lostTopTarget(node, link, get, () => graph(building))
  )
    return
  const previous = graph(spatialAncestry(get, source).building ?? source.parentId ?? source.id)
  const original = previous[source.id]
  const shown =
    original && boundTop(original)?.target === boundTop(source)?.target ? original : source
  Object.assign(node, follow.release(shown, previous))
}
