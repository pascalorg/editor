import { getWallEffectiveHeightForNodes } from '../../hooks/spatial-grid/spatial-grid-manager'
import { underRoof } from '../../intent/roof-top'
import { wallSupportForNodes } from '../../lib/opening-floor-datum'
import { queryNodes } from '../../runtime/node-queries'
import { editRecord, recordEdits } from '../../runtime/record-edits'
import {
  type AnyNode,
  type AnyNodeId,
  getWallTrimFaces,
  getWallTrimSlotId,
  WALL_FACE_REGION_LIMIT,
  WALL_TRIM_DEFAULTS,
  type WallFace,
  type WallFaceRegion,
  type WallNode,
  type WallTrimSpan,
  type ZoneNode,
} from '../../schema'
import { hasNativeTrait } from '../../schema/element-base-kinds'
import { assertDerivedNodeWrites } from '../../store/derived-node-guard'
import { areSemanticValuesEqual } from '../../utils/semantic-equal'
import { levelWalls, mergeWallRows } from './wall-authoring'
import { getWallZoneSpans, resolveWallFaceChain } from './wall-finish'
import { reverseWallDirection } from './wall-frame'
import { reverseWallTop, type WallTopFields, wallTopShape } from './wall-top'
import type { WallTopologyChanges } from './wall-topology'

// Joining two walls that continue each other at a shared end: the delete heal
// (store `deleteNodes`) and the explicit merge share the geometry and style checks.

export type WallAttachmentUpdate = { id: AnyNodeId; data: Partial<AnyNode> }

function pointsEqual(a: [number, number], b: [number, number], tolerance = 1e-6) {
  const dx = a[0] - b[0]
  const dz = a[1] - b[1]
  return dx * dx + dz * dz <= tolerance * tolerance
}

function wallLength(wall: Pick<WallNode, 'start' | 'end'>) {
  return Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
}

export function getWallEndpointAtPoint(
  wall: Pick<WallNode, 'start' | 'end'>,
  point: [number, number],
): 'start' | 'end' | null {
  if (pointsEqual(wall.start, point)) return 'start'
  if (pointsEqual(wall.end, point)) return 'end'
  return null
}

function getWallFreeEndpoint(wall: Pick<WallNode, 'start' | 'end'>, sharedPoint: [number, number]) {
  return pointsEqual(wall.start, sharedPoint) ? wall.end : wall.start
}

/**
 * The first thing two walls disagree on (for the merge's explanation), or null.
 * The delete heal is strict: room sides must match, and a wall following the
 * storey never joins one with an explicit height. An explicit merge compares
 * what is visible instead — `heightOf` resolves each wall's actual height — and
 * leaves the sides to room detection, which reclassifies the merged wall. Sloped
 * tops are matched by `mergedWallTop`, which also builds the merged top.
 */
export function wallStyleMismatch(
  a: WallNode,
  b: WallNode,
  options: { sides: boolean; heightOf?: (wall: WallNode) => number },
): string | null {
  if ((a.parentId ?? null) !== (b.parentId ?? null)) return 'floor'
  if (Math.abs((a.curveOffset ?? 0) - (b.curveOffset ?? 0)) > 1e-6) return 'curve'
  if (Math.abs((a.thickness ?? 0.2) - (b.thickness ?? 0.2)) > 1e-6) return 'thickness'
  const opposite =
    (a.end[0] - a.start[0]) * (b.end[0] - b.start[0]) +
      (a.end[1] - a.start[1]) * (b.end[1] - b.start[1]) <
    0
  const alignedB = opposite ? { ...b, ...reverseWallDirection(b) } : b
  if (a.justification !== alignedB.justification) return 'justification'
  // Bounded hidden trim is also authored intent; do not lose its settings in a merge.
  const bounded = (['skirting', 'crown', 'chairRail'] as const).some(
    (kind) => a[kind]?.spans !== undefined || b[kind]?.spans !== undefined,
  )
  const { heightOf } = options
  if (
    !(slopes(a) || slopes(b)) &&
    (heightOf
      ? Math.abs(heightOf(a) - heightOf(b)) > 1e-6
      : (a.height == null) !== (b.height == null) ||
        Math.abs((a.height ?? 0) - (b.height ?? 0)) > 1e-6)
  )
    return 'height'
  // Faces are compared as the merged wall will carry them: b read in a's direction. An unpainted
  // face's default follows its room side, which room detection reclassifies, so it is set aside.
  const painted = (wall: WallNode) => ({ ...wall, frontSide: undefined, backSide: undefined })
  for (const face of ['a', 'b'] as const) {
    if (
      JSON.stringify(resolveWallFaceChain(painted(a), face)) !==
      JSON.stringify(resolveWallFaceChain(painted(alignedB), face))
    )
      return `side ${face.toUpperCase()} finish`
  }
  if (wallTrimSignature(a, bounded) !== wallTrimSignature(alignedB, bounded)) return 'trim'
  if (options.sides && (a.frontSide !== b.frontSide || a.backSide !== b.backSide))
    return 'room sides'
  if (a.visible !== b.visible) return 'visibility'
  return null
}

/** Every trim as it draws: which faces, which profile and size, which finish per face. */
function wallTrimSignature(wall: WallNode, includeHidden = false): string {
  return JSON.stringify(
    (['skirting', 'crown', 'chairRail'] as const).map((kind) => {
      const trim = { ...WALL_TRIM_DEFAULTS[kind], ...(wall[kind] ?? {}) }
      if (!trim.enabled && !includeHidden) return null
      const faces = getWallTrimFaces(trim.sides)
      return {
        enabled: trim.enabled,
        faces,
        profile: trim.profile,
        height: trim.height,
        proud: trim.proud,
        offsetY: trim.offsetY ?? null,
        finishes: faces.map((face) => wall.slots?.[getWallTrimSlotId(face, kind)] ?? null),
      }
    }),
  )
}

function readsBackwards(
  wall: Pick<WallNode, 'start' | 'end'>,
  start: [number, number],
  end: [number, number],
) {
  return (
    (wall.end[0] - wall.start[0]) * (end[0] - start[0]) +
      (wall.end[1] - wall.start[1]) * (end[1] - start[1]) <
    0
  )
}

/** Trim coordinates follow the same physical faces through explicit merges and delete heals. */
export function mergeWallTrims(
  walls: readonly WallNode[],
  start: [number, number],
  end: [number, number],
): Partial<Pick<WallNode, 'skirting' | 'crown' | 'chairRail'>> {
  const length = Math.hypot(end[0] - start[0], end[1] - start[1])
  const station = (point: [number, number]) =>
    ((point[0] - start[0]) * (end[0] - start[0]) + (point[1] - start[1]) * (end[1] - start[1])) /
    length
  const aligned = walls.map((wall) =>
    readsBackwards(wall, start, end) ? { ...wall, ...reverseWallDirection(wall) } : wall,
  )
  return Object.fromEntries(
    (['skirting', 'crown', 'chairRail'] as const).flatMap((kind) => {
      if (!walls.some((wall) => wall[kind]?.spans !== undefined)) return []
      const spans = aligned
        .flatMap((wall) => {
          const trim = wall[kind]
          if (!trim) return []
          const source: WallTrimSpan[] =
            trim.spans ?? getWallTrimFaces(trim.sides).map((face) => ({ face }))
          const from = station(wall.start)
          const pieceLength = wallLength(wall)
          return source.flatMap((span) => {
            const a = from + Math.max(0, span.u0 ?? 0)
            const b = from + Math.min(pieceLength, span.u1 ?? pieceLength)
            if (b - a <= 1e-6) return []
            return [
              {
                face: span.face,
                ...(span.u0 === undefined && a <= 1e-6 ? {} : { u0: Math.max(0, a) }),
                ...(span.u1 === undefined && b >= length - 1e-6 ? {} : { u1: Math.min(length, b) }),
              },
            ]
          })
        })
        .sort((a, b) => a.face.localeCompare(b.face) || (a.u0 ?? 0) - (b.u0 ?? 0))
      return [[kind, { ...WALL_TRIM_DEFAULTS[kind], ...aligned[0]?.[kind], spans }]]
    }),
  )
}

const REGION_EPSILON = 1e-6

function sameRegionBody(left: WallFaceRegion, right: WallFaceRegion) {
  return (
    left.face === right.face &&
    left.finish === right.finish &&
    left.v0 === right.v0 &&
    left.v1 === right.v1
  )
}

/**
 * Both walls' paint regions in the merged wall's coordinates: faces read in its
 * direction, stations measured from its start, each region clipped to the stretch
 * its own wall covered (an open bound stays open only at a merged-wall end), and
 * matching regions that meet at the joint joined into one. Null when a face would
 * exceed the region limit.
 */
export function mergeWallFaceRegions(
  walls: readonly WallNode[],
  mergedStart: [number, number],
  mergedEnd: [number, number],
): WallFaceRegion[] | null {
  const mergedLength = Math.hypot(mergedEnd[0] - mergedStart[0], mergedEnd[1] - mergedStart[1])
  if (mergedLength < 1e-9) return []
  const tx = (mergedEnd[0] - mergedStart[0]) / mergedLength
  const tz = (mergedEnd[1] - mergedStart[1]) / mergedLength
  const station = (point: [number, number]) =>
    (point[0] - mergedStart[0]) * tx + (point[1] - mergedStart[1]) * tz
  const seenIds = new Set<string>()
  const out: WallFaceRegion[] = []
  for (const wall of walls) {
    const regions = wall.faceRegions ?? []
    if (regions.length === 0) continue
    const length = wallLength(wall)
    const backwards = readsBackwards(wall, mergedStart, mergedEnd)
    const from = Math.min(station(wall.start), station(wall.end))
    const to = Math.max(station(wall.start), station(wall.end))
    const toMerged = (u: number) => (backwards ? to - u : from + u)
    for (const region of regions) {
      const low = backwards ? region.u1 : region.u0
      const high = backwards ? region.u0 : region.u1
      const u0 = Math.max(from, low === undefined ? from : toMerged(low))
      const u1 = Math.min(to, high === undefined ? to : toMerged(high))
      if (u1 - u0 <= REGION_EPSILON && length > REGION_EPSILON) continue
      let id = region.id
      if (seenIds.has(id)) id = `${region.id}-${wall.id}`
      seenIds.add(id)
      const { u0: _u0, u1: _u1, ...body } = region
      out.push({
        ...body,
        id,
        face: backwards ? (region.face === 'a' ? 'b' : 'a') : region.face,
        ...(u0 <= REGION_EPSILON ? {} : { u0 }),
        ...(u1 >= mergedLength - REGION_EPSILON ? {} : { u1 }),
      })
    }
  }
  // Coalesce a region that continues another across the joint.
  const merged: WallFaceRegion[] = []
  for (const region of out) {
    const joined = merged.findIndex(
      (other) =>
        sameRegionBody(other, region) &&
        ((other.u1 !== undefined &&
          Math.abs(other.u1 - (region.u0 ?? 0)) <= REGION_EPSILON &&
          region.u0 !== undefined) ||
          (region.u1 !== undefined &&
            Math.abs(region.u1 - (other.u0 ?? 0)) <= REGION_EPSILON &&
            other.u0 !== undefined)),
    )
    if (joined < 0) {
      merged.push(region)
      continue
    }
    const other = merged[joined]!
    const u0 =
      other.u0 === undefined || region.u0 === undefined ? undefined : Math.min(other.u0, region.u0)
    const u1 =
      other.u1 === undefined || region.u1 === undefined ? undefined : Math.max(other.u1, region.u1)
    const { u0: _a, u1: _b, ...body } = other
    merged[joined] = {
      ...body,
      ...(u0 === undefined ? {} : { u0 }),
      ...(u1 === undefined ? {} : { u1 }),
    }
  }
  for (const face of ['a', 'b'] as const) {
    if (merged.filter((region) => region.face === face).length > WALL_FACE_REGION_LIMIT) return null
  }
  return merged
}

/**
 * Zone references after `secondary` is absorbed into `primary` (which spans
 * `mergedStart → mergedEnd`): boundary ids follow the kept wall, and override
 * entries move onto it with their face read in its direction. Null when the two
 * walls disagree on a room's override for a face they both border — joining
 * would repaint part of that room.
 */
export function planMergedZoneReferences(
  nodes: Record<AnyNodeId, AnyNode>,
  primary: WallNode,
  secondary: WallNode,
  mergedStart: [number, number],
  mergedEnd: [number, number],
): Array<{ id: AnyNodeId; data: Partial<ZoneNode> }> | null {
  const faceOf = (wall: WallNode, face: WallFace): WallFace =>
    readsBackwards(wall, mergedStart, mergedEnd) ? (face === 'a' ? 'b' : 'a') : face
  const updates: Array<{ id: AnyNodeId; data: Partial<ZoneNode> }> = []
  for (const node of queryNodes(nodes, { type: 'zone' })) {
    if (node?.type !== 'zone') continue
    const touchesBoundary = node.boundaryWallIds?.includes(secondary.id) ?? false
    const entries = node.wallOverrides ?? []
    const touchesOverrides = entries.some(
      (entry) => entry.wallId === secondary.id || entry.wallId === primary.id,
    )
    if (!(touchesBoundary || touchesOverrides)) continue
    const data: Partial<ZoneNode> = {}
    if (touchesBoundary)
      data.boundaryWallIds = [
        ...new Set(node.boundaryWallIds.map((id) => (id === secondary.id ? primary.id : id))),
      ]
    if (touchesOverrides) {
      const byFace = new Map<WallFace, Map<WallNode['id'], string>>()
      for (const entry of entries) {
        const wall =
          entry.wallId === primary.id ? primary : entry.wallId === secondary.id ? secondary : null
        if (!wall) continue
        const face = faceOf(wall, entry.face)
        const faces = byFace.get(face) ?? new Map()
        faces.set(wall.id, entry.finish)
        byFace.set(face, faces)
      }
      const merged: NonNullable<ZoneNode['wallOverrides']> = entries.filter(
        (entry) => entry.wallId !== primary.id && entry.wallId !== secondary.id,
      )
      for (const [face, finishes] of byFace) {
        const values = [...new Set(finishes.values())]
        if (values.length > 1) return null
        for (const wall of [primary, secondary]) {
          if (finishes.has(wall.id)) continue
          // The other wall borders this room on the same face without the override.
          const spans = getWallZoneSpans(wall, [node])
          if (spans.some((span) => faceOf(wall, span.face) === face)) return null
        }
        merged.push({ wallId: primary.id, face, finish: values[0]! })
      }
      data.wallOverrides = merged
    }
    updates.push({ id: node.id as AnyNodeId, data })
  }
  return updates
}

export function areWallStylesCompatible(a: WallNode, b: WallNode) {
  return wallStyleMismatch(a, b, { sides: true }) === null
}

/** Whether a wall's top is anything but one plain height by what it stores. */
const slopes = (wall: WallNode) => Boolean(wall.endHeightOffset || wall.topProfile)

/** What a wall's top goes by: a roof, a shape of its own, or its plain height. */
const topKind = (wall: WallNode) => (underRoof(wall) ? 'roof' : wall.topProfile ? 'shape' : 'plain')

/**
 * The kept wall's top once `secondary` joins it at `joint`: nothing changes between flat walls;
 * sloped ones take the start height and the summed end offset along the kept wall. Null when the
 * tops don't continue one line — a step at the joint or a different rise per metre. Two under one
 * roof stay under it and two shapes of their own run on as one; neither joins another kind of top.
 * `heightAt` reads a wall's body height at a chord fraction.
 */
export function mergedWallTop(
  primary: WallNode,
  secondary: WallNode,
  joint: [number, number],
  heightAt: (wall: WallNode, t: number) => number,
): WallTopFields | null {
  if (topKind(primary) !== topKind(secondary)) return null
  if (underRoof(primary)) return areSemanticValuesEqual(primary.top, secondary.top) ? {} : null
  if (!(slopes(primary) || slopes(secondary))) return {}
  const reversed = readsBackwards(secondary, primary.start, primary.end)
  const along = (wall: WallNode, backwards: boolean) => {
    const heights = [heightAt(wall, 0), heightAt(wall, 1)]
    const [from, to] = backwards ? [heights[1]!, heights[0]!] : [heights[0]!, heights[1]!]
    return { from, to, rise: (to - from) / Math.max(wallLength(wall), 1e-9) }
  }
  const primaryFirst = getWallEndpointAtPoint(primary, joint) === 'end'
  if (primary.topProfile && secondary.topProfile) {
    const line = (wall: WallNode) => {
      const own = wall.topProfile!.map(({ t }) => ({ t, height: heightAt(wall, t) }))
      return wall === secondary && reversed ? reverseWallTop(own) : own
    }
    const walls = primaryFirst ? [primary, secondary] : [secondary, primary]
    const [from, to] = [line(walls[0]!), line(walls[1]!)]
    if (Math.abs(from.at(-1)!.height - to[0]!.height) > 1e-4) return null
    const share =
      wallLength(walls[0]!) / Math.max(wallLength(primary) + wallLength(secondary), 1e-9)
    return wallTopShape([
      ...from.map(({ t, height }) => ({ t: t * share, height })),
      ...to.slice(1).map(({ t, height }) => ({ t: share + t * (1 - share), height })),
    ])
  }
  const first = primaryFirst ? along(primary, false) : along(secondary, reversed)
  const second = primaryFirst ? along(secondary, reversed) : along(primary, false)
  if (Math.abs(first.to - second.from) > 1e-6 || Math.abs(first.rise - second.rise) > 1e-6)
    return null
  return {
    // A start that stays where it was keeps its height mode, storey-bound included.
    height: primaryFirst ? primary.height : reversed ? first.from : secondary.height,
    endHeightOffset: first.to - first.from + (second.to - second.from),
  }
}

export function areWallsCollinearAcrossPoint(
  a: WallNode,
  b: WallNode,
  sharedPoint: [number, number],
) {
  const freeA = getWallFreeEndpoint(a, sharedPoint)
  const freeB = getWallFreeEndpoint(b, sharedPoint)
  const ax = freeA[0] - sharedPoint[0]
  const az = freeA[1] - sharedPoint[1]
  const bx = freeB[0] - sharedPoint[0]
  const bz = freeB[1] - sharedPoint[1]
  const lenA = Math.hypot(ax, az)
  const lenB = Math.hypot(bx, bz)

  if (lenA < 1e-6 || lenB < 1e-6) return false

  const cross = (ax * bz - az * bx) / (lenA * lenB)
  const dot = (ax * bx + az * bz) / (lenA * lenB)
  return Math.abs(cross) <= 1e-4 && dot < -0.999
}

export function resolveMergedWallEndpoints(
  primary: WallNode,
  secondary: WallNode,
  sharedPoint: [number, number],
): { start: [number, number]; end: [number, number] } {
  const primaryEndpoint = getWallEndpointAtPoint(primary, sharedPoint)
  const secondaryEndpoint = getWallEndpointAtPoint(secondary, sharedPoint)

  if (primaryEndpoint === 'end' && secondaryEndpoint === 'start') {
    return { start: primary.start, end: secondary.end }
  }
  if (primaryEndpoint === 'start' && secondaryEndpoint === 'end') {
    return { start: secondary.start, end: primary.end }
  }
  // The kept wall never turns around: its sides, finishes and hosted faces stay
  // where they are. Meeting start-to-start or end-to-end, the absorbed wall is
  // the one read backwards.
  if (primaryEndpoint === 'start' && secondaryEndpoint === 'start') {
    return { start: reverseWallDirection(secondary).start!, end: primary.end }
  }

  return { start: primary.start, end: reverseWallDirection(secondary).end! }
}

/**
 * Hosted nodes live in the wall's local frame (+X along it, +Z its front, yaw
 * 0 front / π back). A wall read backwards turns that frame by 180° about Y,
 * so the face and the yaw swap and the caller mirrors depth. Hinges, handles
 * and swing hang off the node's own yaw (the plan symbol flips them from it),
 * so they stay as stored. Door and window casing is kept per wall face, so it
 * swaps faces too and stays on the same side of the wall.
 */
export function reversedWallChildPatch(child: AnyNode): Partial<AnyNode> {
  const patch: Record<string, unknown> = {}
  if ('side' in child && (child.side === 'front' || child.side === 'back')) {
    patch.side = child.side === 'front' ? 'back' : 'front'
  }
  if (hasNativeTrait(child, 'wallCut')) {
    const [faceA, faceB] = [child.casingFaceA === true, child.casingFaceB === true]
    if (faceA !== faceB) Object.assign(patch, { casingFaceA: faceB, casingFaceB: faceA })
  }
  if ('rotation' in child && Array.isArray(child.rotation)) {
    const yaw = child.rotation[1] + Math.PI
    patch.rotation = [
      child.rotation[0],
      Math.atan2(Math.sin(yaw), Math.cos(yaw)),
      child.rotation[2],
    ]
  }
  return patch as Partial<AnyNode>
}

export function buildMergedWallAttachmentUpdates(
  primary: WallNode,
  secondary: WallNode,
  mergedWallId: AnyNodeId,
  mergedStart: [number, number],
  mergedEnd: [number, number],
  nodes: Record<AnyNodeId, AnyNode>,
): WallAttachmentUpdate[] {
  const mergedLength = Math.max(
    Math.hypot(mergedEnd[0] - mergedStart[0], mergedEnd[1] - mergedStart[1]),
    1e-6,
  )
  const tangentX = (mergedEnd[0] - mergedStart[0]) / mergedLength
  const tangentZ = (mergedEnd[1] - mergedStart[1]) / mergedLength
  const updates: WallAttachmentUpdate[] = []

  const wallChildren = [...(primary.children ?? []), ...(secondary.children ?? [])] as AnyNodeId[]
  for (const childId of wallChildren) {
    const child = nodes[childId]
    if (!child) continue
    // Every child moves to the kept wall: deleting the absorbed wall would
    // otherwise take a child left on it along. Only positioned ones re-place.
    const rehost = { parentId: mergedWallId, wallId: mergedWallId }
    if (!('position' in child && Array.isArray(child.position))) {
      updates.push({ id: childId, data: rehost as Partial<AnyNode> })
      continue
    }

    const sourceWall = child.parentId === secondary.id ? secondary : primary
    const sourceLength = Math.max(wallLength(sourceWall), 1e-6)
    const reversed =
      (sourceWall.end[0] - sourceWall.start[0]) * tangentX +
        (sourceWall.end[1] - sourceWall.start[1]) * tangentZ <
      0
    const mirrored = reversed ? reversedWallChildPatch(child) : {}
    const localX = typeof child.position[0] === 'number' ? child.position[0] : 0
    const worldX =
      sourceWall.start[0] + ((sourceWall.end[0] - sourceWall.start[0]) * localX) / sourceLength
    const worldZ =
      sourceWall.start[1] + ((sourceWall.end[1] - sourceWall.start[1]) * localX) / sourceLength
    const nextLocalX = Math.max(
      0,
      Math.min(
        mergedLength,
        (worldX - mergedStart[0]) * tangentX + (worldZ - mergedStart[1]) * tangentZ,
      ),
    )

    updates.push({
      id: childId,
      data: {
        ...rehost,
        ...mirrored,
        ...('surfaceBinding' in child && child.surfaceBinding
          ? {
              surfaceBinding: {
                ...child.surfaceBinding,
                target: rehost.parentId ?? child.parentId,
                u: nextLocalX,
                feature: reversed
                  ? child.surfaceBinding.feature === 'a'
                    ? 'b'
                    : 'a'
                  : child.surfaceBinding.feature,
              },
            }
          : {}),
        position: [
          nextLocalX,
          child.position[1],
          reversed ? -child.position[2] : child.position[2],
        ] as typeof child.position,
        ...('wallT' in child ? { wallT: nextLocalX / mergedLength } : {}),
      } as Partial<AnyNode>,
    })
  }

  // The single-child projection helper passes one wall twice. A real merge
  // must also transfer surface-bound siblings and rebase the kept wall's u.
  if (primary.id !== secondary.id) {
    const merged = {
      ...primary,
      id: mergedWallId as WallNode['id'],
      start: mergedStart,
      end: mergedEnd,
    }
    let after: Record<AnyNodeId, AnyNode> | undefined
    for (const node of queryNodes(nodes, {})) {
      if (!('surfaceBinding' in node && node.surfaceBinding)) continue
      const binding = node.surfaceBinding
      const source =
        binding.target === primary.id ? primary : binding.target === secondary.id ? secondary : null
      if (!source) continue
      const reversed =
        (source.end[0] - source.start[0]) * tangentX +
          (source.end[1] - source.start[1]) * tangentZ <
        0
      const start =
        (source.start[0] - mergedStart[0]) * tangentX +
        (source.start[1] - mergedStart[1]) * tangentZ
      const u = start + (reversed ? -binding.u : binding.u)
      if (!after) {
        after = editRecord(nodes) as Record<AnyNodeId, AnyNode>
        delete after[primary.id]
        delete after[secondary.id]
        after[merged.id] = merged
      }
      const lift =
        wallSupportForNodes(source, nodes).elevation - wallSupportForNodes(merged, after).elevation
      const feature = reversed ? (binding.feature === 'a' ? 'b' : 'a') : binding.feature
      updates.push({
        id: node.id,
        data: {
          surfaceBinding: { ...binding, target: mergedWallId, feature, u, v: binding.v + lift },
        } as Partial<AnyNode>,
      })
    }
  }

  return updates
}

/**
 * Merges a straight run of adjoining walls into one — the inverse of a split.
 * Every joint must hold exactly these walls (a T or a cross stays split), and
 * neighbours must continue in line and look alike (`wallStyleMismatch`: same
 * thickness, visible height and finish). The wall with the most attachments
 * keeps its id and height mode; openings and wall items keep their world
 * position on it.
 */
export function planWallMerge(
  nodes: Record<AnyNodeId, AnyNode>,
  wallIds: readonly AnyNodeId[],
): { changes: WallTopologyChanges; wallId: WallNode['id'] } {
  const walls = [...new Set(wallIds)]
    .map((id) => nodes[id])
    .filter((node): node is WallNode => hasNativeTrait(node, 'joins'))
  if (walls.length < 2 || walls.length !== new Set(wallIds).size)
    throw Error('Select two or more walls to merge.')
  if (walls.some((wall) => (wall.curveOffset ?? 0) !== 0))
    throw Error('Only straight walls can be merged.')
  const levelId = walls[0]!.parentId ?? null
  if (walls.some((wall) => (wall.parentId ?? null) !== levelId))
    throw Error('Merge walls on the same floor.')

  const virtual = editRecord<AnyNode>(nodes)
  const [primary, ...rest] = [...walls].sort(
    (a, b) => (b.children?.length ?? 0) - (a.children?.length ?? 0) || a.id.localeCompare(b.id),
  )
  let merged = primary!
  let remaining = rest
  while (remaining.length > 0) {
    let next: WallNode | undefined
    let joint: [number, number] | undefined
    for (const wall of remaining) {
      joint = [merged.start, merged.end].find((end) => getWallEndpointAtPoint(wall, end) !== null)
      if (joint) {
        next = wall
        break
      }
      // A tolerance join already identifies both ports. Close only this
      // explicit seam in the scratch graph before the exact merge.
      for (const link of merged.links ?? []) {
        if (
          link.target !== wall.id ||
          !(link.port === 'start' || link.port === 'end') ||
          !(link.targetPort === 'start' || link.targetPort === 'end')
        )
          continue
        const point = merged[link.port]
        if (!pointsEqual(point, wall[link.targetPort], 0.001)) continue
        joint = point
        next = { ...wall, [link.targetPort]: point }
        virtual[wall.id] = next
        break
      }
      if (next) break
    }
    if (!(next && joint)) throw Error('Merge walls that touch end to end.')
    if (!areWallsCollinearAcrossPoint(merged, next, joint))
      throw Error('Merge walls that continue in a straight line.')
    // A wall meeting the joint from the side stays T'd into the merged wall's
    // body there; one running along the line would be buried in it.
    const runX = merged.end[0] - merged.start[0]
    const runZ = merged.end[1] - merged.start[1]
    const alongRun = (wall: WallNode) => {
      const free = getWallFreeEndpoint(wall, joint)
      const x = free[0] - joint[0]
      const z = free[1] - joint[1]
      const length = Math.hypot(x, z) * Math.hypot(runX, runZ)
      return length < 1e-12 || Math.abs(x * runZ - z * runX) / length < 1e-4
    }
    const currentWalls = levelWalls(virtual, levelId)
    const atJoint = currentWalls.filter(
      (node): node is WallNode =>
        hasNativeTrait(node, 'joins') &&
        node.id !== merged.id &&
        node.id !== next.id &&
        (node.parentId ?? null) === levelId &&
        getWallEndpointAtPoint(node, joint) !== null,
    )
    if (atJoint.some(alongRun))
      throw Error('Another wall meets this joint, so merging would disconnect it.')
    const mismatch = wallStyleMismatch(merged, next, {
      sides: false,
      heightOf: (wall) => getWallEffectiveHeightForNodes(wall, virtual, 0),
    })
    if (mismatch) throw Error(`These walls have a different ${mismatch}.`)
    const top = mergedWallTop(merged, next, joint, (wall, t) =>
      getWallEffectiveHeightForNodes(wall, virtual, t),
    )
    if (!top)
      throw Error(
        topKind(merged) === topKind(next) && !underRoof(merged)
          ? 'These walls have a different slope.'
          : 'These walls have different tops.',
      )

    const { start, end } = resolveMergedWallEndpoints(merged, next, joint)
    const faceRegions = mergeWallFaceRegions([merged, next], start, end)
    if (!faceRegions)
      throw Error(
        `Merging would leave more than ${WALL_FACE_REGION_LIMIT} paint regions on a side.`,
      )
    const zoneUpdates = planMergedZoneReferences(virtual, merged, next, start, end)
    if (!zoneUpdates) throw Error('These walls have a different room finish.')
    for (const update of buildMergedWallAttachmentUpdates(
      merged,
      next,
      merged.id,
      start,
      end,
      virtual,
    )) {
      virtual[update.id] = { ...virtual[update.id]!, ...update.data } as AnyNode
    }
    const { faceRegions: _regions, connector: _connector, ...kept } = merged
    merged = {
      ...kept,
      ...top,
      ...mergeWallTrims([merged, next], start, end),
      ...(faceRegions.length > 0 ? { faceRegions } : {}),
      start,
      end,
      // Ids without a node are dropped rather than carried onto the kept wall.
      children: [
        ...new Set([
          ...(merged.children ?? []),
          ...(next.children ?? []).filter((id) => virtual[id as AnyNodeId]),
        ]),
      ],
    } as WallNode
    virtual[merged.id] = merged
    delete virtual[next.id]
    for (const [id, row] of mergeWallRows(currentWalls, merged, next.id)) {
      const wall = virtual[id]
      if (hasNativeTrait(wall, 'joins')) virtual[id] = { ...wall, links: [...row] }
    }
    merged = virtual[merged.id] as WallNode
    for (const update of zoneUpdates)
      virtual[update.id] = { ...virtual[update.id]!, ...update.data } as AnyNode
    remaining = remaining.filter((wall) => wall.id !== next.id)
  }

  const changes: WallTopologyChanges = {
    create: [],
    update: [...recordEdits(virtual)!.keys()]
      .flatMap((id) => virtual[id] ?? [])
      .filter((node) => nodes[node.id] && node !== nodes[node.id])
      .map((node) => ({ id: node.id, data: node })),
    delete: walls.filter((wall) => !virtual[wall.id]).map((wall) => wall.id),
  }
  // The longer span can place a low end over an existing raised floor.
  // Surface the same conflict in the merge preview as in the hosted writer.
  assertDerivedNodeWrites(nodes, changes)
  return { changes, wallId: merged.id }
}
