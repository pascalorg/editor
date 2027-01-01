import {
  pointInPolygon as containsPoint,
  type Point2D,
  polygonsOverlap,
} from '../lib/polygon-relations'
import { levelById, queryNodes } from '../runtime/node-queries'
import { isNativeWall } from '../schema/element-base-kinds'
import type { ItemNode } from '../schema/nodes/item'
import type { AnyNode } from '../schema/types'
import { getStoredLevelHeight } from '../services/storey'
import { surfaceRegionContainsPoint } from '../services/surface-region'
import {
  checkedEvaluation,
  checkedParameterPatch,
  type ProceduralItemNode,
  snapParameters,
} from './node'
import { isFurnishing, isProceduralItem, resolveLocalPose } from './node-frames'
import { type Evaluation, evaluateRecipe, type Surface, type Vec3 } from './recipe'
import { boundsOf, boxCorners, composeFrames, frame, transformPoint } from './spatial'
import { nodeLevelFrame } from './world-pose'

export type QueryNodes = Readonly<Record<string, AnyNode | ProceduralItemNode>>
/** A ceiling design's cut as a hole ring in its ceiling's local [x, z], or null. */
export function proceduralCeilingHole(node: ProceduralItemNode): [number, number][] | null {
  if (node.recipe.mounting?.attachTo !== 'ceiling') return null
  return ceilingHole(node, evaluateRecipe(node.recipe, node.parameters))
}
function ceilingHole(node: ProceduralItemNode, e: Evaluation): [number, number][] | null {
  const cut = e.cuts.find((c) => c.host === 'ceiling')
  const reference = e.surfaces.find((s) => s.id === node.recipe.mounting?.reference)
  if (!(cut && reference)) return null
  // Same pose as proceduralLocalPose: the reference sits at the node's ceiling position.
  const f = frame(node.position, node.rotation)
  return cut.ring.map(([x, z]) => {
    const p = transformPoint(f, [x - reference.position[0], 0, z - reference.position[2]])
    return [p[0], p[2]]
  })
}
function localBounds(node: ProceduralItemNode | ItemNode) {
  if (isProceduralItem(node)) return evaluateRecipe(node.recipe, node.parameters)
  const d = node.asset.dimensions.map((v, i) => v * node.scale[i]!) as Vec3
  return { min: [-d[0] / 2, 0, -d[2] / 2] as Vec3, max: [d[0] / 2, d[1], d[2] / 2] as Vec3 }
}
export function attachmentBounds(child: ProceduralItemNode | ItemNode) {
  const b = localBounds(child)
  return boundsOf(
    boxCorners(b.min, b.max).map((p) => transformPoint(frame(child.position, child.rotation), p)),
  )
}
export function attachmentRegionsOverlap(
  a: ReturnType<typeof attachmentBounds>,
  b: ReturnType<typeof attachmentBounds>,
) {
  return (
    a.min[0] < b.max[0] - 1e-6 &&
    a.max[0] > b.min[0] + 1e-6 &&
    a.min[2] < b.max[2] - 1e-6 &&
    a.max[2] > b.min[2] + 1e-6
  )
}
function ceilingContainsFootprint(outer: Point2D[], footprint: Point2D[]) {
  if (!footprint.every((p) => containsPoint(p, outer))) return false
  // A concave boundary can cross a footprint whose corners all lie inside.
  // Clip each boundary segment against the open, convex footprint interior.
  return !outer.some((a, i) => {
    const b = outer[(i + 1) % outer.length]!
    let enter = 0
    let exit = 1
    for (let j = 0; j < footprint.length; j++) {
      const c = footprint[j]!,
        d = footprint[(j + 1) % footprint.length]!
      const distance = (p: Point2D) =>
        ((d[0] - c[0]) * (p[1] - c[1]) - (d[1] - c[1]) * (p[0] - c[0])) /
          Math.hypot(d[0] - c[0], d[1] - c[1]) -
        1e-6
      const start = distance(a),
        end = distance(b)
      if (start <= 0 && end <= 0) return false
      if (start <= 0) enter = Math.max(enter, -start / (end - start))
      else if (end <= 0) exit = Math.min(exit, start / (start - end))
      if (enter >= exit) return false
    }
    return enter < exit
  })
}
/** A drag previews continuous values, but release snaps every supplied parameter. Both must fit. */
export function previewParameterPatch(
  node: ProceduralItemNode,
  id: string,
  value: number,
  readNodes: () => QueryNodes,
) {
  const checked = checkedParameterPatch(node, id, value)
  if (!checked) return null
  try {
    const { node: candidate, evaluation } = checked
    const nodes = readNodes()
    checkRelations(candidate, nodes, evaluation)
    const snapped = snapParameters(candidate.recipe, candidate.parameters)
    if (Object.keys(snapped).some((key) => !Object.is(snapped[key], candidate.parameters[key]))) {
      const settled = { ...candidate, parameters: snapped }
      checkRelations(settled, nodes, checkedEvaluation(settled))
    }
    return { parameters: candidate.parameters }
  } catch {
    return null
  }
}
export function validateProceduralRelations(raw: AnyNode | ProceduralItemNode, nodes: QueryNodes) {
  if (!isProceduralItem(raw)) return
  checkRelations(raw, nodes, evaluateRecipe(raw.recipe, raw.parameters))
}
// Occupancy is a placement policy. Existing designs can overlap, including deliberate
// overrides, so merely opening or validating a stored scene must not enforce it.
export function validateProceduralPlacement(node: ProceduralItemNode, nodes: QueryNodes) {
  checkRelations(node, nodes, evaluateRecipe(node.recipe, node.parameters), true)
}

function wallBounds(node: ProceduralItemNode, nodes: QueryNodes, evaluation: Evaluation) {
  const pose = resolveLocalPose(node, nodes, evaluation)
  const basis = frame(pose.position, pose.rotation)
  return boundsOf(boxCorners(evaluation.min, evaluation.max).map((p) => transformPoint(basis, p)))
}

function checkRelations(
  node: ProceduralItemNode,
  nodes: QueryNodes,
  evaluation: Evaluation,
  placing = false,
) {
  const draft = node.metadata as { isNew?: boolean; isTransient?: boolean } | undefined
  const awaitingHost =
    (draft?.isNew || draft?.isTransient) &&
    !node.wallId &&
    node.parentId &&
    levelById(nodes, node.parentId)
  if (node.recipe.mounting?.attachTo === 'ceiling' && !awaitingHost) {
    const ceiling = node.parentId ? nodes[node.parentId] : undefined
    if (ceiling?.type !== 'ceiling' || node.wallId || node.side)
      throw new Error('This design needs a ceiling host')
    if (Math.abs(node.rotation[0]) > 1e-8 || Math.abs(node.rotation[2]) > 1e-8)
      throw new Error('Ceiling designs allow Y rotation only')
    if (Math.abs(node.position[1]) > 1e-6)
      throw new Error('The top reference must be flush with the ceiling')
    const pose = resolveLocalPose(node, nodes, evaluation)
    const f = frame(pose.position, pose.rotation)
    // Moving parts of a recessed design must stay within the storey through their whole travel.
    const extent = evaluation.reach ?? evaluation
    const b = boundsOf(boxCorners(extent.min, extent.max).map((p) => transformPoint(f, p)))
    const height = nodeLevelFrame(ceiling.id, nodes).position[1]
    const level = ceiling.parentId ? nodes[ceiling.parentId] : undefined
    // A recessed design rises into the plenum through its own cut.
    const recessed = evaluation.cuts.length > 0
    if (
      b.min[1] + height < -1e-6 ||
      (!recessed && b.max[1] > 1e-6) ||
      b.max[1] + height >
        getStoredLevelHeight((level?.type === 'level' ? level : undefined) ?? {}) + 1e-6
    )
      throw new Error('The hanging design must fit below the ceiling within the level height')
    const footprint: Point2D[] = [
      [evaluation.min[0], evaluation.min[2]],
      [evaluation.max[0], evaluation.min[2]],
      [evaluation.max[0], evaluation.max[2]],
      [evaluation.min[0], evaluation.max[2]],
    ].map(([x, z]) => {
      const p = transformPoint(f, [x!, 0, z!])
      return [p[0], p[2]]
    })
    if (
      !ceilingContainsFootprint(ceiling.polygon, footprint) ||
      ceiling.holes.some((hole) => polygonsOverlap(hole, footprint))
    )
      throw new Error('The hanging design must fit inside the ceiling, outside its holes')
    const ring = ceilingHole(node, evaluation)
    if (
      ring &&
      (!ceilingContainsFootprint(ceiling.polygon, ring) ||
        ceiling.holes.some((hole) => polygonsOverlap(hole, ring)))
    )
      throw new Error('The design’s ceiling cut must fit inside the ceiling, outside its holes')
  } else if (node.recipe.mounting?.attachTo === 'wall-side' && !awaitingHost) {
    const wall = node.wallId ? nodes[node.wallId] : undefined
    if (!isNativeWall(wall) || node.parentId !== wall.id)
      throw new Error('This design needs a wall host')
    if (wall.curveOffset) throw new Error('Curved wall mounting is not supported yet')
    if (node.rotation.some((v) => Math.abs(v) > 1e-8))
      throw new Error('Move the item onto a wall face or press R to flip it')
    const b = wallBounds(node, nodes, evaluation)
    const length = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
    const level = wall.parentId ? nodes[wall.parentId] : undefined
    const height = wall.height ?? (level?.type === 'level' ? level : undefined)?.height ?? 2.5
    if (
      b.min[0] < -1e-6 ||
      b.max[0] > length + 1e-6 ||
      b.min[1] < -1e-6 ||
      b.max[1] > height + 1e-6 ||
      node.position[2] < 0
    )
      throw new Error('The mounted item must fit on the wall')
    if (placing) {
      for (const other of queryNodes(nodes, { parentId: wall.id, type: 'procedural-item' })) {
        if (
          !isProceduralItem(other) ||
          other.id === node.id ||
          other.wallId !== wall.id ||
          (other.side ?? 'front') !== (node.side ?? 'front')
        )
          continue
        const box = wallBounds(other, nodes, evaluateRecipe(other.recipe, other.parameters))
        if (b.min.every((v, i) => v < box.max[i]! - 1e-6 && b.max[i]! > box.min[i]! + 1e-6))
          throw new Error('Another design occupies this part of the wall')
      }
    }
  } else if (
    node.wallId ||
    (node.parentId && ['wall', 'ceiling'].includes(nodes[node.parentId]?.type ?? ''))
  )
    throw new Error('A floor design cannot be attached to a wall or ceiling')
  const regions = new Map<string, ReturnType<typeof attachmentBounds>[]>()
  for (const childId of node.children) {
    const child = nodes[childId]
    if (!child || child.parentId !== node.id) throw new Error('Invalid hosted child link')
    if (!isFurnishing(child)) throw new Error('Unsupported hosted child')
    if (node.attachments[childId] === undefined) continue
    const surface = evaluation.surfaces.find((s) => s.id === node.attachments[childId])
    if (!surface) throw new Error('Choose a named attachment surface for the child')
    const b = attachmentBounds(child)
    if (
      !surfaceRegionContainsPoint(
        { kind: 'rect', size: [surface.size[0] / 2, surface.size[1] / 2] },
        [(b.min[0] + b.max[0]) / 2, (b.min[2] + b.max[2]) / 2],
      ) ||
      Math.abs(b.min[1]) > 1e-6
    )
      throw new Error(`The hosted item does not fit on ${surface.label}`)
    // A fresh duplicate initially overlaps its source; only committed children occupy a surface.
    if (child.metadata?.isNew === true) continue
    const occupied = regions.get(surface.id) ?? []
    if (occupied.some((a) => attachmentRegionsOverlap(a, b)))
      throw new Error(`Another item occupies ${surface.label}`)
    occupied.push(b)
    regions.set(surface.id, occupied)
  }
}
export function queryProceduralItem(node: ProceduralItemNode, nodes: QueryNodes) {
  const e = evaluateRecipe(node.recipe, node.parameters),
    f = nodeLevelFrame(node.id, nodes[node.id] === node ? nodes : { ...nodes, [node.id]: node })
  const bounds = boundsOf(boxCorners(e.min, e.max).map((p) => transformPoint(f, p)))
  return {
    id: node.id,
    kind: node.type,
    classification: node.recipe.classification ?? null,
    hostId: node.parentId,
    wallId: node.wallId ?? null,
    parameters: e.parameters,
    localBounds: { min: e.min, max: e.max, dimensions: e.dimensions },
    levelBounds: bounds,
    frame: f,
    footprint: [
      [bounds.min[0], bounds.min[2]],
      [bounds.max[0], bounds.min[2]],
      [bounds.max[0], bounds.max[2]],
      [bounds.min[0], bounds.max[2]],
    ],
    surfaces: e.surfaces.map((s: Surface) => ({
      ...s,
      frame: composeFrames(f, frame(s.position, s.rotation)),
    })),
    children: node.children,
  }
}
