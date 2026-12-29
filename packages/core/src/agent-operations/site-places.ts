import {
  type BaseSlabIndex,
  createBaseLiftLookup,
  createBaseSlabIndex,
  liftedManualSlab,
} from '../lib/floor-construction-lift'
import { resolveLinkedLevelPrototype, transformLinkedLevelPoint } from '../lib/level-instance'
import type { MultiPolygon, Ring } from '../lib/polygon-boolean'
import {
  type Bounds,
  boundsOf,
  boxCorners,
  type Frame,
  transformPoint,
} from '../procedural-items/spatial'
import { worldPoses } from '../procedural-items/world-pose'
import type { AnyNode, GeometryArtifactManifest, ItemNode, LevelNode, SlabNode } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import { transformScriptManifestPoint } from '../services/item-space'
import { scriptItemToLevel } from '../services/script-item-place'
import { queryNodes } from './scene-queries'
import type { SceneNodes } from './types'

export type SitePoint = [number, number, number]
/** From a node's own frame, or its storey's, to the site's. */
export type ToSite = (point: SitePoint) => SitePoint

/**
 * Where a scene's content stands in the site frame. A storey's content has one place for the storey
 * and one for each linked storey that shows it again.
 */
export type SitePlaces = {
  /** Null too where a host is missing or hosts itself: the schema check names those. */
  pose(id: string): Frame | null
  storeys: ReadonlyMap<string, readonly ToSite[]>
  /** Of a scripted item on a storey, a building or the site; empty for any other. */
  item(item: ItemNode): ToSite[]
}

/**
 * From a script item's own points to the site, for an item hosted on a building or the site, which
 * has no storey to stand in. Undefined for an animated build or a pose that is not finite.
 */
function scriptedToSite(node: ItemNode, pose: Frame): ToSite | undefined {
  const bounds = node.source?.manifest.bounds
  if (!bounds || node.source?.manifest.animations?.length) return
  const place: ToSite = (point) =>
    transformScriptManifestPoint(node, node.asset.scale ?? [1, 1, 1], pose, point)
  const corners = boxCorners(bounds.min, bounds.max).flatMap(place)
  return corners.every(Number.isFinite) ? place : undefined
}

export function sitePlaces(nodes: SceneNodes): SitePlaces {
  const poses = worldPoses(nodes)
  const poseOf = (id: string) => {
    try {
      return poses.pose(id)
    } catch {
      return null
    }
  }
  const storeys = new Map<string, ToSite[]>()
  for (const level of queryNodes<LevelNode>(nodes, { type: 'level' })) {
    if (level.visible === false) continue
    const linked = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level) : null
    const pose = poseOf(level.id)
    if (!pose || (level.instanceOf && !linked)) continue
    const toSite: ToSite = linked
      ? ([x, y, z]) => {
          const [lx, lz] = transformLinkedLevelPoint(x, z, linked.rotationDeg, linked.mirrorAxis)
          return transformPoint(pose, [lx, y, lz])
        }
      : (point) => transformPoint(pose, point)
    const source = linked?.prototype.id ?? level.id
    storeys.set(source, [...(storeys.get(source) ?? []), toSite])
  }
  return {
    pose: poseOf,
    storeys,
    item: (item) => {
      const host = item.parentId ? nodes[item.parentId] : undefined
      if (host?.type === 'level') {
        const toLevel = scriptItemToLevel(item, nodes)
        if (!toLevel) return []
        return (storeys.get(host.id) ?? []).map((place) => (point) => place(toLevel(point)))
      }
      if (host?.type !== 'building' && host?.type !== 'site') return []
      const pose = poseOf(item.id)
      const toSite = pose && scriptedToSite(item, pose)
      return toSite ? [toSite] : []
    },
  }
}

/** Each slab's top in its storey, raised by the floor construction under it as it is drawn. */
export function slabTops(nodes: SceneNodes): (slab: SlabNode) => number {
  const getBaseLift = createBaseLiftLookup(nodes)
  const bases = new Map<string | null, BaseSlabIndex>()
  return (slab) => {
    const host = slab.parentId ?? null
    let index = bases.get(host)
    if (!index) {
      index = createBaseSlabIndex(
        host ? queryNodes(nodes, { type: 'slab', parentId: host }).filter(isNativeSlab) : [],
      )
      bases.set(host, index)
    }
    return liftedManualSlab(nodes, slab, index, getBaseLift).elevation
  }
}

/** Whether a place keeps the vertical: plan outlines and heights stay readable apart. */
export function upright(toSite: ToSite): boolean {
  const [x0, , z0] = toSite([0, 0, 0])
  const [x1, y1, z1] = toSite([0, 1, 0])
  return Math.hypot(x1 - x0, z1 - z0) < 1e-6 && y1 > toSite([0, 0, 0])[1]
}

export const siteBox = (bounds: { min: SitePoint; max: SitePoint }, toSite: ToSite): Bounds =>
  boundsOf(boxCorners(bounds.min, bounds.max).map(toSite))

export const siteRing = (ring: readonly (readonly [number, number])[], toSite: ToSite): Ring =>
  ring.map(([x, z]) => {
    const [sx, , sz] = toSite([x, 0, z])
    return [sx, sz]
  })

export const ringBounds = (ring: Ring) => {
  const xs = ring.map(([x]) => x)
  const zs = ring.map(([, z]) => z)
  return { x0: Math.min(...xs), z0: Math.min(...zs), x1: Math.max(...xs), z1: Math.max(...zs) }
}

type Band = NonNullable<GeometryArtifactManifest['shape']>['bands'][number]
export const bandPlan = (band: Band, toSite: ToSite): MultiPolygon =>
  band.polygons.map(({ outer, holes = [] }) => ({
    outer: siteRing(outer, toSite),
    holes: holes.map((hole) => siteRing(hole, toSite)),
  }))

export const labelOf = (node: AnyNode | undefined, id: string) =>
  node?.name ? `"${node.name}" (${id})` : id

const CELL_M = 8
type Extent = { min: SitePoint; max: SitePoint }

/** Things by the plan cells their box covers, to ask only for the ones near a box. */
export function planIndex<Thing extends Extent>(things: readonly Thing[], reach: number) {
  const cells = new Map<string, Thing[]>()
  const cellsOf = function* ({ min, max }: Extent, margin: number) {
    const cell = (value: number) => Math.floor(value / CELL_M)
    for (let x = cell(min[0] - margin); x <= cell(max[0] + margin); x++)
      for (let z = cell(min[2] - margin); z <= cell(max[2] + margin); z++) yield `${x},${z}`
  }
  for (const thing of things)
    for (const key of cellsOf(thing, 0)) {
      const cell = cells.get(key)
      if (cell) cell.push(thing)
      else cells.set(key, [thing])
    }
  return (box: Extent): Set<Thing> => {
    const near = new Set<Thing>()
    for (const key of cellsOf(box, reach)) for (const thing of cells.get(key) ?? []) near.add(thing)
    return near
  }
}
