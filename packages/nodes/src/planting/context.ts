import {
  type GeometryContext,
  type PlantingNode,
  plantingBedInputs,
  plantingSiteInputs,
  resolvePlantingAccept,
  resolveSiteGround,
} from '@pascal-app/core'
import { siteContextNodes } from '../shared/site-context'
import type { SiteGroundAffected } from '../shared/site-ground-invalidation'

/** Both representations read the same Site snapshot and exclusion predicate as agent facts. */
export function plantingContext(node: PlantingNode, ctx?: Partial<GeometryContext>) {
  const nodes = siteContextNodes(node, ctx)
  const ground = resolveSiteGround(node.parentId, nodes)
  return { ground, accept: resolvePlantingAccept(node, nodes, ground) }
}

/** Beds whose ground or obstacles nearby an edit changed; the others keep their plants. */
export const plantingBedsReached: SiteGroundAffected = (ids, siteId, before, after) => {
  const was = plantingSiteInputs(siteId, before)
  const now = plantingSiteInputs(siteId, after)
  return ids.filter((id) => {
    const bed = after[id]
    if (bed?.type !== 'planting') return true
    const a = plantingBedInputs(bed, was)
    const b = plantingBedInputs(bed, now)
    return a.length !== b.length || a.some((part, i) => part !== b[i])
  })
}
