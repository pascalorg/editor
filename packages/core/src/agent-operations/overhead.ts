import { containsPoint, type MultiPolygon } from '../lib/polygon-boolean'
import type { CeilingNode, ItemNode } from '../schema'
import { isNativeRoofSegment, isNativeSlab } from '../schema/element-base-kinds'
import { resolveCeilingHeight } from '../services/level-height'
import { queryNodes } from './scene-queries'
import { bandPlan, ringBounds, type SitePlaces, siteBox, siteRing, slabTops } from './site-places'
import type { SceneNodes } from './types'

/** Something that can stand over a place: its underside and its outline, in the site frame. */
type Cover = { y: number; box: ReturnType<typeof ringBounds>; plan: () => MultiPolygon }

/**
 * Reads what is over any point of the site: ceilings, floor plates, roofs and the shells that wrap a
 * building, linked storeys' included. Answers the lowest underside above `y`, or null under the sky.
 */
export function readOverhead(nodes: SceneNodes, places: SitePlaces) {
  const covers: Cover[] = []
  const add = (y: number, plan: MultiPolygon) =>
    covers.push({ y, box: ringBounds(plan.flatMap(({ outer }) => outer)), plan: () => plan })
  const topOf = slabTops(nodes)
  for (const slab of queryNodes(nodes, { type: 'slab' })) {
    if (!isNativeSlab(slab) || slab.visible === false || slab.polygon.length < 3) continue
    const underside = topOf(slab) - Math.max(slab.thickness, 0)
    for (const toSite of places.storeys.get(slab.parentId ?? '') ?? [])
      add(toSite([0, underside, 0])[1], [
        {
          outer: siteRing(slab.polygon, toSite),
          holes: slab.holes.map((hole) => siteRing(hole, toSite)),
        },
      ])
  }
  for (const ceiling of queryNodes<CeilingNode>(nodes, { type: 'ceiling' })) {
    if (ceiling.polygon.length < 3) continue
    const height = resolveCeilingHeight(ceiling, nodes)
    for (const toSite of places.storeys.get(ceiling.parentId ?? '') ?? [])
      add(toSite([0, height, 0])[1], [
        {
          outer: siteRing(ceiling.polygon, toSite),
          holes: ceiling.holes.map((hole) => siteRing(hole, toSite)),
        },
      ])
  }
  for (const roof of queryNodes(nodes, { type: 'roof-segment' })) {
    if (!isNativeRoofSegment(roof)) continue
    const pose = roof.visible === false ? null : places.pose(roof.id)
    if (!pose) continue
    const [x, z] = [roof.width / 2, roof.depth / 2]
    const outer = [
      [-x, -z],
      [x, -z],
      [x, z],
      [-x, z],
    ].map(([px, pz]): [number, number] => [
      pose.position[0] + pose.axes[0][0] * px! + pose.axes[2][0] * pz!,
      pose.position[2] + pose.axes[0][2] * px! + pose.axes[2][2] * pz!,
    ])
    add(pose.position[1] + roof.wallHeight, [{ outer, holes: [] }])
  }
  for (const item of queryNodes<ItemNode>(nodes, { type: 'item' })) {
    const manifest = item.source?.manifest
    if (!manifest?.shape || item.visible === false || item.transversal !== 'envelope') continue
    for (const toSite of places.item(item)) {
      const { min, max } = siteBox(manifest.bounds, toSite)
      for (const band of manifest.shape.bands)
        covers.push({
          y: toSite([0, band.y0, 0])[1],
          box: { x0: min[0], z0: min[2], x1: max[0], z1: max[2] },
          plan: () => bandPlan(band, toSite),
        })
    }
  }
  return ([x, z]: readonly [number, number], y: number): number | null => {
    let lowest: number | null = null
    for (const cover of covers) {
      if (cover.y < y || (lowest !== null && cover.y >= lowest)) continue
      const { x0, z0, x1, z1 } = cover.box
      if (x < x0 || x > x1 || z < z0 || z > z1) continue
      if (containsPoint(cover.plan(), [x, z])) lowest = cover.y
    }
    return lowest
  }
}
