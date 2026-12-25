import type { AnyNode, AnyNodeId, StairNode, StairSegmentNode } from '../../schema'
import { isNativeSlab, isNativeStair } from '../../schema/element-base-kinds'
import { resolveStairConstruction } from './stair-construction'
import { resolveStairArcDimensions } from './stair-layout'
import { resolveStairWinder, resolveStairWinderFootprint } from './stair-winder'

/**
 * Stair footprint geometry shared by the slab-opening sync and the
 * alignment-anchor adapters. A stair has no single box footprint: straight
 * stairs are a cumulative chain of `stair-segment` children, curved / spiral
 * stairs are an annular sector stored entirely on the parent. Both reduce to
 * an XZ bounding box here so callers that only need "where does the stair sit
 * in plan" (alignment guides) don't have to re-walk the geometry.
 *
 * All math is in the building-local XZ frame, matching `node.position`.
 */

export type StairFootprintAABB = { minX: number; minZ: number; maxX: number; maxZ: number }

type SegmentTransform = {
  position: [number, number, number]
  rotation: number
}

/**
 * XZ rotation in the stair geometry convention (equivalent to rotating by
 * `-angle` in standard math): positive `angle` turns local +Z toward +X. Every
 * stair helper — slab openings, floor-plan emitter, this footprint — shares it,
 * so anchors line up with the rendered stair.
 */
export function rotateXZ(x: number, z: number, angle: number): [number, number] {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return [x * cos + z * sin, -x * sin + z * cos]
}

/**
 * Cumulative per-segment transforms for a straight (segment-chained) stair.
 * Each flight attaches to the previous segment's end; `attachmentSide` rotates
 * the chain ±90° (left / right) or continues straight (front). Positions are in
 * the stair's local frame (before the stair's own `position` / `rotation`).
 */
export function computeSegmentTransforms(
  segments: readonly (Pick<StairSegmentNode, 'width' | 'length' | 'height' | 'attachmentSide'> &
    Partial<Pick<StairSegmentNode, 'stepCount' | 'winder'>>)[],
): SegmentTransform[] {
  const transforms: SegmentTransform[] = []
  let currentX = 0
  let currentY = 0
  let currentZ = 0
  let currentRot = 0

  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]
    if (!segment) continue

    if (index === 0) {
      transforms.push({ position: [currentX, currentY, currentZ], rotation: currentRot })
      continue
    }

    const previous = segments[index - 1]
    if (!previous) continue

    let attachX = 0
    let attachZ = 0
    let rotationDelta = 0

    const winder = previous.winder
      ? resolveStairWinder({ ...previous, stepCount: previous.stepCount ?? 1 })
      : null
    if (winder) {
      attachX = winder.exit.position[0]
      attachZ = winder.exit.position[2]
      rotationDelta = winder.exit.rotation
    } else
      switch (segment.attachmentSide) {
        case 'front':
          attachX = 0
          attachZ = previous.length
          break
        case 'left':
          attachX = previous.width / 2
          attachZ = previous.length / 2
          rotationDelta = Math.PI / 2
          break
        case 'right':
          attachX = -previous.width / 2
          attachZ = previous.length / 2
          rotationDelta = -Math.PI / 2
          break
      }

    const [deltaX, deltaZ] = rotateXZ(attachX, attachZ, currentRot)
    currentX += deltaX
    currentY += previous.height
    currentZ += deltaZ
    currentRot += rotationDelta

    transforms.push({ position: [currentX, currentY, currentZ], rotation: currentRot })
  }

  return transforms
}

function emptyBox(): StairFootprintAABB {
  return {
    minX: Number.POSITIVE_INFINITY,
    minZ: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxZ: Number.NEGATIVE_INFINITY,
  }
}

/** Grow `box` to include the world-plan point produced by rotating the
 *  stair-local point by the stair's rotation and offsetting by its position. */
function extendByLocal(box: StairFootprintAABB, stair: StairNode, localX: number, localZ: number) {
  const [wx, wz] = rotateXZ(localX, localZ, stair.rotation ?? 0)
  extend(box, stair.position[0] + wx, stair.position[2] + wz)
}

function extend(box: StairFootprintAABB, x: number, z: number) {
  if (x < box.minX) box.minX = x
  if (x > box.maxX) box.maxX = x
  if (z < box.minZ) box.minZ = z
  if (z > box.maxZ) box.maxZ = z
}

function finiteBox(box: StairFootprintAABB): StairFootprintAABB | null {
  return Number.isFinite(box.minX) && Number.isFinite(box.minZ) ? box : null
}

/**
 * The plan outline of each visible segment of a straight stair's chain (a flight with its nosing, a
 * landing, a winder's own outline), in the stair's level frame: an L or U stair covers these, not
 * its bounding box.
 */
export function stairSegmentFootprints(
  stair: StairNode,
  nodes: Readonly<Record<string, AnyNode>>,
): [number, number][][] {
  const segments = (stair.children ?? [])
    .map((childId) => nodes[childId as AnyNodeId] as StairSegmentNode | undefined)
    .filter((segment): segment is StairSegmentNode => segment?.type === 'stair-segment')
  const transforms = computeSegmentTransforms(segments)
  return segments.flatMap((segment, index) => {
    const transform = transforms[index]
    if (!transform || segment.visible === false) return []
    const halfWidth = segment.width / 2
    const nose =
      segment.segmentType === 'landing'
        ? 0
        : (resolveStairConstruction(segment, stair)?.nosing ?? 0)
    // Segment-local footprint: X across the flight, Z along the run from the
    // attachment edge (0) to the far edge (length).
    const corners: [number, number][] = resolveStairWinderFootprint(segment, stair) ?? [
      [-halfWidth, -nose],
      [halfWidth, -nose],
      [halfWidth, segment.length],
      [-halfWidth, segment.length],
    ]
    return [
      corners.map(([cornerX, cornerZ]): [number, number] => {
        const [offsetX, offsetZ] = rotateXZ(cornerX, cornerZ, transform.rotation)
        const [x, z] = rotateXZ(
          transform.position[0] + offsetX,
          transform.position[2] + offsetZ,
          stair.rotation ?? 0,
        )
        return [stair.position[0] + x, stair.position[2] + z]
      }),
    ]
  })
}

/** Bounding box of a straight stair's segment chain, walking the children. */
function straightStairAABB(
  stair: StairNode,
  nodes: Readonly<Record<string, AnyNode>>,
): StairFootprintAABB | null {
  const box = emptyBox()
  for (const outline of stairSegmentFootprints(stair, nodes))
    for (const [x, z] of outline) extend(box, x, z)
  return finiteBox(box)
}

const ARC_SAMPLES = 48

/** Bounding box of a curved / spiral stair's annular sector (plus the
 *  integrated spiral top landing when present). */
function arcStairAABB(stair: StairNode): StairFootprintAABB | null {
  const layout = resolveStairArcDimensions(stair, 0)
  const { innerRadius, outerRadius } = layout
  const rawSweep = layout.sweepAngle
  const sweep =
    Math.sign(rawSweep || 1) * Math.min(Math.abs(rawSweep + layout.nosingSweep), Math.PI * 2)
  const start = -rawSweep / 2 - layout.nosingSweep

  const box = emptyBox()
  // Sample both rims across the sweep — the extremes can fall on either the
  // arc ends or an axis crossing in between, so we need the full sweep.
  for (let step = 0; step <= ARC_SAMPLES; step += 1) {
    const angle = start + (sweep * step) / ARC_SAMPLES
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    extendByLocal(box, stair, cos * innerRadius, sin * innerRadius)
    extendByLocal(box, stair, cos * outerRadius, sin * outerRadius)
  }

  // Integrated spiral top landing renders as an angular extension of the
  // annular stair body, not as a rectangular box outside the outer rim.
  if (layout.landingSweep) {
    const landingSweep = layout.landingSweep
    const landingSteps = Math.max(1, Math.ceil(Math.abs(landingSweep) / (Math.PI / 24)))
    for (let step = 0; step <= landingSteps; step += 1) {
      const angle = rawSweep / 2 + (landingSweep * step) / landingSteps
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      extendByLocal(box, stair, cos * innerRadius, sin * innerRadius)
      extendByLocal(box, stair, cos * outerRadius, sin * outerRadius)
    }
  }

  return finiteBox(box)
}

/**
 * XZ bounding box of a stair's plan footprint, or null when it can't be
 * determined (a straight stair whose segment children aren't in `nodes`).
 * Straight stairs need the children to walk the flight chain; curved / spiral
 * stairs are derived from the parent alone, so `nodes` is optional for them.
 */
export function stairFootprintAABB(
  stair: StairNode,
  nodes?: Readonly<Record<string, AnyNode>>,
): StairFootprintAABB | null {
  if ((stair.stairType ?? 'straight') === 'straight') {
    return nodes ? straightStairAABB(stair, nodes) : null
  }
  return arcStairAABB(stair)
}

export function stairArrivalOpening(
  stair: StairNode,
  nodes: Readonly<Record<string, AnyNode>>,
): [number, number][] {
  let start: [number, number]
  let end: [number, number]
  if (stair.stairType === 'straight') {
    const segments = stair.children
      .map((id) => nodes[id])
      .filter((node): node is StairSegmentNode => node?.type === 'stair-segment')
    const segment = segments.at(-1)
    const transform = computeSegmentTransforms(segments).at(-1)
    if (!segment || !transform) return []
    const winder = resolveStairWinder(segment)
    const point = (x: number): [number, number] => {
      const [localX, localZ] = winder
        ? (() => {
            const [dx, dz] = rotateXZ(x, 0, winder.exit.rotation)
            return [winder.exit.position[0] + dx, winder.exit.position[2] + dz]
          })()
        : [x, segment.length]
      const [dx, dz] = rotateXZ(localX!, localZ!, transform.rotation)
      return [transform.position[0] + dx, transform.position[2] + dz]
    }
    start = point(-segment.width / 2)
    end = point(segment.width / 2)
  } else {
    const layout = resolveStairArcDimensions(stair, 0)
    const inner = layout.innerRadius
    const outer = layout.outerRadius
    const angle = layout.sweepAngle / 2 + layout.landingSweep
    start = [Math.cos(angle) * inner, Math.sin(angle) * inner]
    end = [Math.cos(angle) * outer, Math.sin(angle) * outer]
  }
  // Straddle the arrival line so wall-face clipping and edge tolerances do not close the gap.
  const length = Math.hypot(end[0] - start[0], end[1] - start[1])
  const nx = (-(end[1] - start[1]) / length) * 0.15
  const nz = ((end[0] - start[0]) / length) * 0.15
  return [
    [start[0] + nx, start[1] + nz],
    [end[0] + nx, end[1] + nz],
    [end[0] - nx, end[1] - nz],
    [start[0] - nx, start[1] - nz],
  ].map(([x, z]) => {
    const [dx, dz] = rotateXZ(x!, z!, stair.rotation)
    return [stair.position[0] + dx, stair.position[2] + dz]
  })
}

export function stairDeckLevelId(
  nodes: Readonly<Record<string, AnyNode>>,
  node?: AnyNode,
): string | undefined {
  const stair = node?.type === 'stair-segment' ? nodes[node.parentId ?? ''] : node
  if (!isNativeStair(stair) || !stair.deckSlabId) return undefined
  const deck = nodes[stair.deckSlabId]
  return isNativeSlab(deck) && deck.support === 'open' ? (deck.parentId ?? undefined) : undefined
}
