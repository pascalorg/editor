import { blockBounds } from '../hooks/spatial-grid/built-in-floor-placed'
import { type GroundRead, resolveSiteGround } from '../lib/ground-read'
import { area, intersection, type MultiPolygon, type Ring } from '../lib/polygon-boolean'
import type { AnyNode, BlockNode, ImportedMeshNode, ItemNode, RockNode } from '../schema'
import {
  isNativeBeam,
  isNativeColumn,
  isNativeRoofSegment,
  isNativeSlab,
  isNativeWall,
} from '../schema/element-base-kinds'
import { columnFootprintHalf } from '../services/column-profile'
import { outlineDistance } from '../services/item-solids'
import { getLevelElevations } from '../services/storey'
import { getWallSurfacePolygon, isCurvedWall } from '../systems/wall/wall-curve'
import { queryNodes } from './scene-queries'
import {
  bandPlan,
  labelOf,
  planIndex,
  ringBounds,
  type SitePoint,
  siteBox,
  sitePlaces,
  siteRing,
  slabTops,
  type ToSite,
  upright,
} from './site-places'
import type { SceneNodes } from './types'
import { registerSceneCheck } from './verify-scene'

export type DetachedStructureIssue = {
  type: 'detached_structure'
  severity: 'warning'
  message: string
  nodeIds: string[]
  details: {
    loosePieces: number
    pieces: number
    nearestNodeId?: string
    gapMeters?: number
    joinedOnlyTo?: string[]
  }
}

/** Two solids this close are joined. */
const CONTACT_M = 0.005
/** Ground is a sampled surface: what stands on it meets it within this. */
const GROUND_CONTACT_M = 0.1
/** Loose matter smaller than this is a detail of the build, not a member. */
const MEMBER_MIN_M = 0.5
const JOINED_SHOWN = 6

const STRUCTURAL =
  /\b(?:truss(?:es)?|struts?|brac(?:e|es|ing)|buttress(?:es)?|exoskeleton|girders?|outriggers?|tie[- ]?rods?|space[- ]?frames?|diagrid)\b/i

function isStructural(item: ItemNode): boolean {
  if (item.transversal) return item.transversal !== 'shaft'
  const { name, category, tags } = item.asset
  return [item.name, name, category, ...(tags ?? [])].some((text) => STRUCTURAL.test(text ?? ''))
}

/** Matter between two heights. */
type Slice = { y0: number; y1: number; plan: MultiPolygon; box: ReturnType<typeof ringBounds> }
/**
 * One connected piece of a node, never smaller than what is drawn: two pieces that do not meet here
 * do not meet in the scene.
 */
type Solid = {
  nodeId: string
  min: SitePoint
  max: SitePoint
  /** Read once something comes close enough to its box. */
  slices: () => Slice[]
}

const slice = (y0: number, y1: number, plan: MultiPolygon): Slice => ({
  y0,
  y1,
  plan,
  box: ringBounds(plan.flatMap(({ outer }) => outer)),
})

function solidOf(nodeId: string, slices: Slice[]): Solid {
  const least = (read: (part: Slice) => number) => Math.min(...slices.map(read))
  const most = (read: (part: Slice) => number) => Math.max(...slices.map(read))
  return {
    nodeId,
    min: [least((s) => s.box.x0), least((s) => s.y0), least((s) => s.box.z0)],
    max: [most((s) => s.box.x1), most((s) => s.y1), most((s) => s.box.z1)],
    slices: () => slices,
  }
}

const rectangle = (x0: number, z0: number, x1: number, z1: number): Ring => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]

function meet(a: Slice, b: Slice): boolean {
  if (a.y0 > b.y1 + CONTACT_M || b.y0 > a.y1 + CONTACT_M) return false
  if (a.box.x0 > b.box.x1 + CONTACT_M || b.box.x0 > a.box.x1 + CONTACT_M) return false
  if (a.box.z0 > b.box.z1 + CONTACT_M || b.box.z0 > a.box.z1 + CONTACT_M) return false
  return (
    area(intersection(a.plan, b.plan)) > 0 || outlineDistance(a.plan, b.plan) <= CONTACT_M + 1e-9
  )
}

const touches = (a: Solid, b: Solid): boolean =>
  a.min.every(
    (low, axis) => low <= b.max[axis]! + CONTACT_M && b.min[axis]! <= a.max[axis]! + CONTACT_M,
  ) && a.slices().some((sa) => b.slices().some((sb) => meet(sa, sb)))

/** The groups `joined` makes of the things it is asked about, by index. */
function groups(count: number, joined: (a: number, b: number) => boolean): number[][] {
  const seen = new Set<number>()
  const result: number[][] = []
  for (let start = 0; start < count; start++) {
    if (seen.has(start)) continue
    const group = [start]
    seen.add(start)
    for (const at of group)
      for (let next = 0; next < count; next++)
        if (!seen.has(next) && joined(at, next)) {
          seen.add(next)
          group.push(next)
        }
    result.push(group)
  }
  return result
}

/** What a script's build occupies, by height band, else the box around it. */
function itemSlices(item: ItemNode, toSite: ToSite): Slice[] {
  const manifest = item.source!.manifest
  const bands = upright(toSite) ? (manifest.shape?.bands ?? []) : []
  const slices = bands.flatMap((band) => {
    const [y0, y1] = [toSite([0, band.y0, 0])[1], toSite([0, band.y1, 0])[1]]
    return bandPlan(band, toSite).map((polygon) => slice(y0, y1, [polygon]))
  })
  if (slices.length) return slices
  const { min, max } = siteBox(manifest.bounds, toSite)
  const ring = rectangle(min[0], min[2], max[0], max[2])
  return [slice(min[1], max[1], [{ outer: ring, holes: [] }])]
}

/** A structural build as its connected pieces. */
function itemPieces(item: ItemNode, toSite: ToSite): Solid[] {
  const slices = itemSlices(item, toSite)
  return groups(slices.length, (a, b) => meet(slices[a]!, slices[b]!)).map((group) =>
    solidOf(
      item.id,
      group.map((at) => slices[at]!),
    ),
  )
}

/** Any other build, whole: it carries, so how its own parts hold together is not asked. */
function itemSupport(item: ItemNode, toSite: ToSite): Solid {
  const { bounds, shape } = item.source!.manifest
  const { min, max } = siteBox(bounds, toSite)
  const margin = shape?.tolerance ?? 0
  let slices: Slice[] | undefined
  return {
    nodeId: item.id,
    min: min.map((low) => low - margin) as SitePoint,
    max: max.map((high) => high + margin) as SitePoint,
    slices: () => {
      slices ??= itemSlices(item, toSite)
      return slices
    },
  }
}

/** What carries: the building's own parts, the rocks and every other scripted object. */
function supportSolids(nodes: SceneNodes, places: ReturnType<typeof sitePlaces>): Solid[] {
  const solids: Solid[] = []
  const elevations = getLevelElevations(nodes)
  const add = (node: AnyNode, y0: number, y1: number, ring: Ring, holes: Ring[] = []) => {
    if (node.visible === false || ring.length < 3) return
    for (const toSite of places.storeys.get(node.parentId ?? '') ?? [])
      solids.push(
        solidOf(node.id, [
          slice(toSite([0, y0, 0])[1], toSite([0, y1, 0])[1], [
            { outer: siteRing(ring, toSite), holes: holes.map((hole) => siteRing(hole, toSite)) },
          ]),
        ]),
      )
  }
  const topOf = slabTops(nodes)
  for (const slab of queryNodes(nodes, { type: 'slab' }).filter(isNativeSlab)) {
    const top = topOf(slab)
    add(slab, top - Math.max(slab.thickness, 0.02), top, slab.polygon, slab.holes)
  }
  for (const wall of queryNodes(nodes, { type: 'wall' }).filter(isNativeWall)) {
    const storey = elevations.get(wall.parentId ?? '')?.height ?? 3
    const outline = getWallSurfacePolygon(wall, isCurvedWall(wall) ? undefined : 1)
    // Between the slab under it and the one over it, whichever way its own height is resolved.
    add(
      wall,
      -0.5,
      Math.max(wall.height ?? 0, storey) + 0.5,
      outline.map(({ x, y }) => [x, y]),
    )
  }
  for (const column of queryNodes(nodes, { type: 'column' }).filter(isNativeColumn)) {
    const { halfX, halfZ } = columnFootprintHalf(column)
    const [x, y, z] = column.position
    const reach = Math.hypot(halfX, halfZ)
    add(
      column,
      y - 0.5,
      y + column.height + 0.5,
      rectangle(x - reach, z - reach, x + reach, z + reach),
    )
  }
  for (const beam of queryNodes(nodes, { type: 'beam' }).filter(isNativeBeam)) {
    const storey = elevations.get(beam.parentId ?? '')?.height ?? 3
    const top = beam.topElevation ?? storey
    const outline = getWallSurfacePolygon(
      { start: beam.start, end: beam.end, thickness: beam.width },
      1,
    )
    add(
      beam,
      top - beam.depth - 0.5,
      top + 0.5,
      outline.map(({ x, y }) => [x, y]),
    )
  }
  const boxed = (node: AnyNode, min: SitePoint, max: SitePoint) => {
    const pose = node.visible === false ? null : places.pose(node.id)
    if (!pose) return
    const box = siteBox(
      { min, max },
      (point) =>
        [0, 1, 2].map(
          (axis) =>
            pose.position[axis]! +
            pose.axes[0][axis]! * point[0] +
            pose.axes[1][axis]! * point[1] +
            pose.axes[2][axis]! * point[2],
        ) as SitePoint,
    )
    const ring = rectangle(box.min[0], box.min[2], box.max[0], box.max[2])
    solids.push(solidOf(node.id, [slice(box.min[1], box.max[1], [{ outer: ring, holes: [] }])]))
  }
  for (const block of queryNodes<BlockNode>(nodes, { type: 'block' })) {
    const { size, center } = blockBounds(block)
    boxed(
      block,
      center.map((at, axis) => at - size[axis]! / 2) as SitePoint,
      center.map((at, axis) => at + size[axis]! / 2) as SitePoint,
    )
  }
  for (const roof of queryNodes(nodes, { type: 'roof-segment' }).filter(isNativeRoofSegment)) {
    const [x, z] = [roof.width / 2 + roof.overhang, roof.depth / 2 + roof.overhang]
    const rise = Math.tan((roof.pitch * Math.PI) / 180) * Math.max(roof.width, roof.depth)
    boxed(roof, [-x, -0.5, -z], [x, roof.wallHeight + rise + 0.5, z])
  }
  for (const mesh of queryNodes<ImportedMeshNode>(nodes, { type: 'imported-mesh' })) {
    const { min, max } = meshBounds(mesh.primitives.map((primitive) => primitive.positions))
    if (min.every(Number.isFinite)) boxed(mesh, min, max)
  }
  for (const rock of queryNodes<RockNode>(nodes, { type: 'rock' })) {
    if (rock.visible === false) continue
    const { heightAt } = resolveSiteGround(rock.parentId, nodes)
    const ground = rock.polygon.map(([x, z]) => heightAt(x, z))
    solids.push(
      solidOf(rock.id, [
        slice(Math.min(...ground) - 0.5, Math.max(...ground) + rock.height, [
          { outer: rock.polygon, holes: [] },
        ]),
      ]),
    )
  }
  return solids
}

function meshBounds(primitives: readonly ArrayLike<number>[]) {
  const min: SitePoint = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ]
  const max: SitePoint = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]
  for (const positions of primitives)
    for (let i = 0; i < positions.length; i++) {
      min[i % 3] = Math.min(min[i % 3]!, positions[i]!)
      max[i % 3] = Math.max(max[i % 3]!, positions[i]!)
    }
  return { min, max }
}

function siteOf(node: AnyNode, nodes: SceneNodes): string | undefined {
  for (let at: AnyNode | undefined = node, hops = 0; at && hops < 8; hops++) {
    if (at.type === 'site') return at.id
    at = at.parentId ? nodes[at.parentId] : undefined
  }
  return undefined
}

function onGround(solid: Solid, heightAt: (x: number, z: number) => number): boolean {
  const samples = 6
  const span = (axis: 0 | 2, step: number) =>
    solid.min[axis] + ((solid.max[axis] - solid.min[axis]) * step) / samples
  for (let i = 0; i <= samples; i++)
    for (let j = 0; j <= samples; j++)
      if (solid.min[1] <= heightAt(span(0, i), span(2, j)) + GROUND_CONTACT_M) return true
  return false
}

const boxGap = (a: Solid, b: Solid) =>
  Math.hypot(
    ...a.min.map((low, axis) => Math.max(0, low - b.max[axis]!, b.min[axis]! - a.max[axis]!)),
  )

/**
 * Trusses, struts, buttresses and façade shells, or pieces of one, that no chain of contacts joins
 * to the building, a rock, another object or the ground. Splitting a build into objects does not
 * hide a gap: contact is read between objects as well as inside each. Solids are read at least as
 * large as they are drawn, so a piece named here is loose, and one not named may still be.
 */
export function detachedStructureIssues(nodes: SceneNodes): DetachedStructureIssue[] {
  const items = queryNodes<ItemNode>(nodes, { type: 'item' }).filter(
    (item) =>
      item.source?.manifest &&
      item.visible !== false &&
      !item.asset.attachTo &&
      nodes[item.parentId ?? '']?.type !== 'item',
  )
  const structural = new Set(items.filter(isStructural).map((item) => item.id))
  if (!structural.size) return []
  const places = sitePlaces(nodes)
  const pieces: Solid[] = []
  const supports = supportSolids(nodes, places)
  for (const item of items)
    for (const toSite of places.item(item))
      if (structural.has(item.id)) pieces.push(...itemPieces(item, toSite))
      else supports.push(itemSupport(item, toSite))

  const supportsNear = planIndex(supports, CONTACT_M)
  const piecesNear = planIndex(pieces, CONTACT_M)
  const grounds = new Map<string | undefined, GroundRead>()
  const groundOf = (piece: Solid) => {
    const site = siteOf(nodes[piece.nodeId]!, nodes)
    const ground = grounds.get(site) ?? resolveSiteGround(site, nodes)
    grounds.set(site, ground)
    return ground
  }
  const held = new Set<Solid>()
  const queue = pieces.filter((piece) => {
    const carried =
      onGround(piece, groundOf(piece).heightAt) ||
      [...supportsNear(piece)].some((support) => touches(piece, support))
    if (carried) held.add(piece)
    return carried
  })
  for (const at of queue)
    for (const piece of piecesNear(at))
      if (!held.has(piece) && touches(at, piece)) {
        held.add(piece)
        queue.push(piece)
      }

  const loose = pieces.filter(
    (piece) =>
      !held.has(piece) &&
      Math.max(...piece.max.map((high, axis) => high - piece.min[axis]!)) >= MEMBER_MIN_M,
  )
  const byItem = new Map<string, Solid[]>()
  for (const piece of loose) byItem.set(piece.nodeId, [...(byItem.get(piece.nodeId) ?? []), piece])
  return [...byItem].map(([id, own]): DetachedStructureIssue => {
    const whole = solidOf(
      id,
      own.flatMap((piece) => piece.slices()),
    )
    let nearest: { id: string; gap: number } | undefined
    for (const other of [...supports, ...held]) {
      const gap = boxGap(whole, other)
      if (!nearest || gap < nearest.gap) nearest = { id: other.nodeId, gap }
    }
    const joined = new Set(
      own.flatMap((piece) =>
        [...piecesNear(piece)]
          .filter((other) => other.nodeId !== id && touches(piece, other))
          .map((other) => other.nodeId),
      ),
    )
    const total = pieces.filter((piece) => piece.nodeId === id).length
    const gap = nearest && Math.round(nearest.gap * 1000) / 1000
    const subject =
      own.length === total
        ? `Structural object ${labelOf(nodes[id], id)} is`
        : `${own.length} of the ${total} separate pieces of structural object ${labelOf(nodes[id], id)} are`
    return {
      type: 'detached_structure',
      severity: 'warning',
      message: `${subject} joined to nothing that carries ${own.length === total ? 'it' : 'them'}: no wall, slab, column, beam, roof, rock, other object or ground.${joined.size ? ` It only meets ${[...joined].slice(0, JOINED_SHOWN).join(', ')}, which nothing carries either.` : ''}${nearest ? ` The nearest is ${labelOf(nodes[nearest.id], nearest.id)}${gap ? `, at least ${gap} m away` : ''}.` : ''} Run its members into what carries them, or add the joint piece.`,
      nodeIds: [id],
      details: {
        loosePieces: own.length,
        pieces: total,
        ...(nearest ? { nearestNodeId: nearest.id } : {}),
        ...(gap ? { gapMeters: gap } : {}),
        ...(joined.size ? { joinedOnlyTo: [...joined].slice(0, JOINED_SHOWN) } : {}),
      },
    }
  })
}

registerSceneCheck({
  name: 'detached structure',
  order: 82,
  run: (nodes) => detachedStructureIssues(nodes),
})
