import { foldRoomName } from '../building/room-use'
import { area, intersection } from '../lib/polygon-boolean'
import type { ItemNode } from '../schema'
import type { ItemSolid } from '../services/item-solids'
import { transformScriptManifestPoint } from '../services/item-space'
import type { LayoutIssue } from '../services/layout-clearance'
import { occupiedSolids } from './occupied-solids'
import { queryNodes } from './scene-queries'
import {
  labelOf,
  ringBounds,
  type SitePlaces,
  siteBox,
  sitePlaces,
  siteRing,
  type ToSite,
  upright,
} from './site-places'
import type { SceneNodes } from './types'

/** Two scripted architectural pieces built into the same volume. */
export type StackedRelief = {
  ids: [string, string]
  names: [string, string]
  /** Plan area they share, their boxes in the site frame, and the smaller one's share inside the other. */
  overlapAreaM2: number
  footprints: [ReturnType<typeof planBox>, ReturnType<typeof planBox>]
  share: number
  /** The way out, for whichever finding names the pair. */
  advice: string
}

/** What a sculpted piece of the building is filed under or called, folded. */
const ARCHITECTURAL =
  /\b(?:facades?|parapets?|structures?|ornaments?|cornices?|bas reliefs?|reliefs?|portals?|claddings?|envelopes?|pediments?|colonnades?|arcades?|balustrades?|buttress(?:es)?)\b/
/** A scripted piece this tall and this wide is a part of the building, whatever it is called (m). */
const LARGE_M = 3
/** Of the smaller piece's volume, from which the two are one place built twice. */
const MIN_SHARE = 0.2
/** With no parts to read, a piece fills its box when that is a relief's, this many times wider than deep. */
const RELIEF_SLENDERNESS = 3
/**
 * A deeper box may be hollow (a parapet's ring, a shell): it says two pieces are one place built
 * twice only when both are called architecture and share this much of the larger box too.
 */
const SAME_BOX_SHARE = 0.5

type Piece = {
  node: ItemNode
  /** Architecture by its words, or by its transversal role. */
  named: boolean
  worded: boolean
  places: {
    box: ReturnType<typeof siteBox>
    solids: ItemSolid[]
    volume: number
    /** False where the solids are only a box that may be hollow. */
    filled: boolean
  }[]
}

const planBox = ({ min, max }: ReturnType<typeof siteBox>) => ({
  minX: min[0],
  maxX: max[0],
  minZ: min[2],
  maxZ: max[2],
})
const volumeOf = (solids: readonly ItemSolid[]) =>
  solids.reduce((sum, { polygons, y0, y1 }) => sum + area(polygons) * (y1 - y0), 0)

/** Where an item stands in the site, a wall's own objects included. */
function placesOf(item: ItemNode, nodes: SceneNodes, places: SitePlaces): ToSite[] {
  if (!item.parentId || nodes[item.parentId]?.type !== 'wall') return places.item(item)
  const pose = item.source?.manifest.animations?.length ? null : places.pose(item.id)
  return pose
    ? [(point) => transformScriptManifestPoint(item, item.asset.scale ?? [1, 1, 1], pose, point)]
    : []
}

function solidsOf(item: ItemNode, toSite: ToSite): { solids: ItemSolid[]; filled: boolean } {
  const manifest = item.source!.manifest
  const read = occupiedSolids(manifest, toSite)
  if (read) return { solids: read, filled: true }
  const { min, max } = manifest.bounds
  const [width, depth] = [max[0] - min[0], max[2] - min[2]]
  const outer = siteRing(
    [
      [min[0], min[2]],
      [max[0], min[2]],
      [max[0], max[2]],
      [min[0], max[2]],
    ],
    toSite,
  )
  const box = {
    polygons: [{ outer, holes: [] }],
    y0: toSite([0, min[1], 0])[1],
    y1: toSite([0, max[1], 0])[1],
  }
  const filled = Math.max(width, depth) >= RELIEF_SLENDERNESS * Math.min(width, depth)
  return { solids: [box], filled }
}

const finite = (point: unknown): point is [number, number, number] =>
  Array.isArray(point) && point.length === 3 && point.every(Number.isFinite)

function readPieces(nodes: SceneNodes): Piece[] {
  const candidates = queryNodes<ItemNode>(nodes, { type: 'item' }).flatMap((node) => {
    const bounds = node.source?.manifest?.bounds
    // A stored manifest may be malformed or unmeasured: it says nothing about where the piece is.
    if (node.source?.kind !== 'script' || node.visible === false) return []
    if (!finite(bounds?.min) || !finite(bounds?.max)) return []
    const text = foldRoomName(`${node.asset?.category} ${node.name ?? node.asset?.name}`)
    const worded = ARCHITECTURAL.test(text.replace(/[-_]+/g, ' '))
    const named = worded || Boolean(node.transversal)
    const [width, height, depth] = [0, 1, 2].map((axis) => bounds.max[axis]! - bounds.min[axis]!)
    return named || (height! >= LARGE_M && Math.max(width!, depth!) >= LARGE_M)
      ? [{ node, named, worded }]
      : []
  })
  if (candidates.length < 2 || !candidates.some(({ named }) => named)) return []
  const places = sitePlaces(nodes)
  const placed = (node: ItemNode): Piece['places'] => {
    try {
      return placesOf(node, nodes, places).flatMap((toSite) => {
        if (!upright(toSite)) return []
        const { solids, filled } = solidsOf(node, toSite)
        const volume = volumeOf(solids)
        return volume > 0
          ? [{ box: siteBox(node.source!.manifest.bounds, toSite), solids, volume, filled }]
          : []
      })
    } catch {
      // A malformed stored manifest is not evidence of an overlap.
      return []
    }
  }
  return candidates.map((piece) => ({ ...piece, places: placed(piece.node) }))
}

const apart = (a: Piece['places'][number]['box'], b: Piece['places'][number]['box']) =>
  [0, 1, 2].some((axis) => a.max[axis]! <= b.min[axis]! || b.max[axis]! <= a.min[axis]!)

/** The volume two pieces share, and the largest plan area they share at one height. */
function shared(a: readonly ItemSolid[], b: readonly ItemSolid[]) {
  let volume = 0
  let plan = 0
  for (const sa of a)
    for (const sb of b) {
      const height = Math.min(sa.y1, sb.y1) - Math.max(sa.y0, sb.y0)
      if (height <= 0) continue
      const [ba, bb] = [sa, sb].map((s) => ringBounds(s.polygons.flatMap(({ outer }) => outer)))
      if (ba!.x1 <= bb!.x0 || bb!.x1 <= ba!.x0 || ba!.z1 <= bb!.z0 || bb!.z1 <= ba!.z0) continue
      const size = area(intersection(sa.polygons, sb.polygons))
      volume += size * height
      plan = Math.max(plan, size)
    }
  return { volume, plan }
}

/**
 * Scripted facades, parapets and other pieces of the building layered one over another: a second
 * relief built where an older one still stands. Read in the site frame, so pieces of a storey, a
 * wall, the building or the site are compared together. A shaft or a frame inside an envelope is
 * the design, not a finding.
 */
export function stackedReliefs(nodes: SceneNodes): StackedRelief[] {
  const pieces = readPieces(nodes)
  const found: StackedRelief[] = []
  for (const [i, a] of pieces.entries())
    for (const b of pieces.slice(i + 1)) {
      if (!(a.named || b.named)) continue
      if (a.node.parentId === b.node.id || b.node.parentId === a.node.id) continue
      const kinds = [a.node.transversal, b.node.transversal]
      if (kinds[0] && kinds[1] && kinds[0] !== kinds[1]) continue
      let worst: { share: number; plan: number; boxes: StackedRelief['footprints'] } | undefined
      for (const pa of a.places)
        for (const pb of b.places) {
          if (apart(pa.box, pb.box)) continue
          const { volume, plan } = shared(pa.solids, pb.solids)
          if (
            !(pa.filled && pb.filled) &&
            !(a.worded && b.worded && volume >= SAME_BOX_SHARE * Math.max(pa.volume, pb.volume))
          )
            continue
          const share = Math.min(1, volume / Math.min(pa.volume, pb.volume))
          if (share > MIN_SHARE && share > (worst?.share ?? 0))
            worst = { share, plan, boxes: [planBox(pa.box), planBox(pb.box)] }
        }
      if (!worst) continue
      const names: [string, string] = [labelOf(a.node, a.node.id), labelOf(b.node, b.node.id)]
      found.push({
        ids: [a.node.id, b.node.id],
        names,
        overlapAreaM2: worst.plan,
        footprints: worst.boxes,
        share: worst.share,
        advice: `${Math.round(100 * worst.share)}% of the smaller scripted piece's volume is inside the other, so their faces intersect: update the existing object (add_object with its nodeId) or replace it and delete the old one, rather than stacking a second relief over it.`,
      })
    }
  return found
}

/**
 * The layout findings with the stacked pieces told: the overlap a pair already has says what to do
 * about it, and a pair the storey-by-storey reading does not see gets its own.
 */
export function withStackedReliefs(issues: LayoutIssue[], nodes: SceneNodes): LayoutIssue[] {
  for (const { ids, names, advice, overlapAreaM2, footprints } of stackedReliefs(nodes)) {
    const known = issues.find(
      ({ type, nodeIds }) => type === 'item_overlap' && ids.every((id) => nodeIds.includes(id)),
    )
    if (known) known.message += ` ${advice}`
    else
      issues.push({
        type: 'item_overlap',
        message: `Scripted pieces overlap: ${names.join(' and ')}. ${advice}`,
        nodeIds: ids,
        overlapAreaM2: Math.round(overlapAreaM2 * 1000) / 1000,
        footprints,
        minimumClearanceMeters: 0,
      })
  }
  return issues
}
