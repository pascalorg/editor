import { area, intersection, type MultiPolygon } from '../lib/polygon-boolean'
import { isDrapedSurface } from '../lib/site-flatwork'
import type { ItemNode } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import { readOverhead } from './overhead'
import { queryNodes } from './scene-queries'
import {
  bandPlan,
  labelOf,
  ringBounds,
  siteBox,
  sitePlaces,
  siteRing,
  slabTops,
  upright,
} from './site-places'
import type { SceneNodes } from './types'
import { registerSceneCheck } from './verify-scene'

export type NearCoplanarIssue = {
  type: 'near_coplanar_faces'
  severity: 'warning'
  message: string
  nodeIds: string[]
  details: {
    gapMeters: number
    requiredGapMeters: number
    overlapSquareMeters: number
    pairs: number
    parts?: string[]
    viewingDistanceMeters: number
  }
}

/** The viewer's camera: its near plane, its field of view and a 24-bit depth buffer. */
const NEAR_PLANE_M = 0.3
const HALF_FOV = (25 * Math.PI) / 180
const DEPTH_STEPS = 2 ** 24
/** Two faces need at least two depth steps between them to be drawn in order. */
const STEPS_APART = 2
/** The most the rule asks for: past it, faces that far apart are drawn as two things. */
const MAX_REQUIRED_GAP_M = 0.05
/** Below this distance the whole scene is seen from close enough for any real thickness. */
const EXTERIOR_DISTANCE_M = 100
/** A smaller overlap is a few pixels at that distance (m²). */
const MIN_OVERLAP_M2 = 1
/** Script faces are recorded to a centimetre: faces of one build at one height are one face. */
const SAME_FACE_M = 0.001
/** What stands at least this far over a face puts it indoors. */
const COVER_CLEARANCE_M = 0.5

type Face = {
  nodeId: string
  part?: string
  y: number
  box: ReturnType<typeof ringBounds>
  /** The face's outline, read once a neighbour is close enough to matter. */
  plan: () => MultiPolygon
}

const once = <Value>(read: () => Value) => {
  let value: Value | undefined
  return () => {
    value ??= read()
    return value
  }
}

const boxArea = ({ x0, z0, x1, z1 }: Face['box']) => (x1 - x0) * (z1 - z0)
const boxOverlap = (a: Face['box'], b: Face['box']) =>
  Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) *
  Math.max(0, Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0))

/** The upward faces of the scene, what is over them, and how far the scene spans. */
function readFaces(nodes: SceneNodes) {
  const places = sitePlaces(nodes)
  const faces: Face[] = []
  const points: [number, number, number][] = []
  const topOf = slabTops(nodes)

  for (const slab of queryNodes(nodes, { type: 'slab' })) {
    if (!isNativeSlab(slab) || slab.visible === false || isDrapedSurface(slab)) continue
    if (slab.polygon.length < 3) continue
    const elevation = topOf(slab)
    for (const toSite of places.storeys.get(slab.parentId ?? '') ?? []) {
      const outer = siteRing(slab.polygon, toSite)
      const face: Face = {
        nodeId: slab.id,
        y: toSite([0, elevation, 0])[1],
        box: ringBounds(outer),
        plan: once(() => [{ outer, holes: slab.holes.map((hole) => siteRing(hole, toSite)) }]),
      }
      points.push([face.box.x0, face.y, face.box.z0], [face.box.x1, face.y, face.box.z1])
      if (boxArea(face.box) >= MIN_OVERLAP_M2) faces.push(face)
    }
  }
  for (const item of queryNodes<ItemNode>(nodes, { type: 'item' })) {
    const manifest = item.source?.manifest
    if (!manifest || item.visible === false || item.asset.attachTo) continue
    const wide = manifest.surfaces.filter((s) => s.polygon.length >= 3)
    if (!wide.length && !item.transversal) continue
    for (const toSite of places.item(item)) {
      if (!upright(toSite)) continue
      const { min, max } = siteBox(manifest.bounds, toSite)
      points.push(min, max)
      const bands = manifest.shape?.bands ?? []
      for (const surface of wide) {
        const outer = siteRing(surface.polygon, toSite)
        const box = ringBounds(outer)
        if (boxArea(box) < MIN_OVERLAP_M2) continue
        faces.push({
          nodeId: item.id,
          part: surface.part,
          y: toSite([0, surface.y, 0])[1],
          box,
          // The recorded outline is a hull: the matter just under the face takes a ring's hole out.
          plan: once(() => {
            const under = bands.filter((band) => band.y0 < surface.y - 0.005).at(-1)
            const hull = [{ outer, holes: [] }]
            return under ? intersection(hull, bandPlan(under, toSite)) : hull
          }),
        })
      }
    }
  }
  return { faces, overheadAt: readOverhead(nodes, places), span: diagonal(points) }
}

function diagonal(points: readonly [number, number, number][]): number {
  if (!points.length) return 0
  const extent = [0, 1, 2].map((axis) => {
    let [low, high] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
    for (const point of points) {
      low = Math.min(low, point[axis]!)
      high = Math.max(high, point[axis]!)
    }
    return high - low
  })
  return Math.hypot(...extent)
}

/** The gap two stacked faces need to be told apart from `distance`: depth steps grow with its square. */
export function requiredGapAt(distance: number): number {
  const step = distance ** 2 / (NEAR_PLANE_M * DEPTH_STEPS)
  return Math.min(MAX_REQUIRED_GAP_M, STEPS_APART * step)
}

/** The middle of an overlap's box: what stands over it is read there. */
function middle(overlap: MultiPolygon): [number, number] {
  const { x0, z0, x1, z1 } = ringBounds(overlap.flatMap(({ outer }) => outer))
  return [(x0 + x1) / 2, (z0 + z1) / 2]
}

/**
 * Outdoor faces stacked closer than the depth buffer tells apart from where the whole scene is
 * seen: markings on a deck, a platform on a terrace. Reads slab tops and the upward faces scripts
 * record, between two nodes or inside one; vertical faces, terrain, water and catalogue models are
 * not read.
 */
export function nearCoplanarIssues(nodes: SceneNodes): NearCoplanarIssue[] {
  const { faces, overheadAt, span } = readFaces(nodes)
  const distance = span / 2 / Math.sin(HALF_FOV)
  if (distance < EXTERIOR_DISTANCE_M) return []
  const required = requiredGapAt(distance)
  faces.sort((a, b) => a.y - b.y)
  const found = new Map<
    string,
    { ids: string[]; gap: number; area: number; pairs: number; parts: Set<string> }
  >()
  for (let i = 0; i < faces.length; i++) {
    const low = faces[i]!
    for (let j = i + 1; j < faces.length && faces[j]!.y - low.y < required - 1e-6; j++) {
      const high = faces[j]!
      const gap = high.y - low.y
      if (low.nodeId === high.nodeId && gap <= SAME_FACE_M) continue
      if (boxOverlap(low.box, high.box) < MIN_OVERLAP_M2) continue
      const overlap = intersection(low.plan(), high.plan())
      const size = area(overlap)
      if (size < MIN_OVERLAP_M2) continue
      // Under a roof it is seen from the room, never from afar.
      if (overheadAt(middle(overlap), high.y + COVER_CLEARANCE_M) !== null) continue
      const ids = [...new Set([high.nodeId, low.nodeId])]
      const key = [...ids].sort().join('|')
      const entry = found.get(key) ?? { ids, gap, area: 0, pairs: 0, parts: new Set<string>() }
      entry.gap = Math.min(entry.gap, gap)
      entry.area += size
      entry.pairs += 1
      for (const { part } of [high, low]) if (part) entry.parts.add(part)
      found.set(key, entry)
    }
  }
  const mm = (value: number) => Math.round(value * 1000) / 1000
  return [...found.values()]
    .sort((a, b) => b.area - a.area)
    .map((entry): NearCoplanarIssue => {
      const [upper, lower] = entry.ids.map((id) => labelOf(nodes[id], id))
      const subject = lower
        ? `${upper} and ${lower} have upward faces`
        : `${upper} has stacked upward faces`
      const parts = [...entry.parts]
      return {
        type: 'near_coplanar_faces',
        severity: 'warning',
        message: `${subject} ${mm(entry.gap)} m apart over about ${Math.round(entry.area * 10) / 10} m²${parts.length ? ` (${parts.join(', ')})` : ''}. The whole scene is seen from about ${Math.round(distance)} m, where faces closer than ${mm(required)} m flicker through each other (z-fighting). Cut the lower face away under the upper one, or keep them ${mm(3 * required)} m apart.`,
        nodeIds: entry.ids,
        details: {
          gapMeters: mm(entry.gap),
          requiredGapMeters: mm(required),
          overlapSquareMeters: Math.round(entry.area * 10) / 10,
          pairs: entry.pairs,
          ...(parts.length ? { parts } : {}),
          viewingDistanceMeters: Math.round(distance),
        },
      }
    })
}

registerSceneCheck({ name: 'near-coplanar faces', order: 82, run: (n) => nearCoplanarIssues(n) })
