import { levelBoundaries } from '../intent/graph'
import { isImmutableNodeRecord, queryNodes } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type {
  AnyNode,
  AnyNodeId,
  DoorNode,
  ItemNode,
  SlabNode,
  WallNode,
  WindowNode,
} from '../schema'
import {
  getCoveringSlabContextToken,
  getLevelAbove,
  getLevelElevations,
  getWallTop,
} from '../services/storey'
import type { WallSlabSupport, WallSlabSupportSegment } from '../systems/slab/slab-support'
import { getCachedLevelMiters } from '../systems/wall/level-miter-cache'
import {
  getWallCurveLength,
  getWallCurveStationAtPoint,
  isCurvedWall,
} from '../systems/wall/wall-curve'
import { getWallPlanFootprint, getWallThickness } from '../systems/wall/wall-footprint'
import { getWallBodyCenterOffset } from '../systems/wall/wall-frame'
import { resolveCutterHost } from './cutter-host'
import { getDoorOpeningSize } from './door-opening'
import { openingHostFacing } from './opening-casing'
import { getOpeningWallCut, wallSupportForNodes } from './opening-floor-datum'
import { wallGeometryHeights } from './wall-geometry-heights'

type Point = [number, number]
type WallBoundsEntry = {
  wall: WallNode
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}
type SlabBoundsEntry = {
  slab: SlabNode
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}
type CachedRoomWallEntry = {
  wall: WallNode
  children: readonly (AnyNode | undefined)[]
  frame: readonly [number, number, number]
  base: number
  levelHeight: number | undefined
  coveringContext: object | null
  verticalRevision: string | undefined
  plan: Point[]
  topElevation: number
  supportElevation: number
  supportBaseElevation: number
  baseSegments: readonly WallSlabSupportSegment[]
  faceBottomA: readonly WallSlabSupportSegment[]
  faceBottomB: readonly WallSlabSupportSegment[]
  hasOpenings: boolean
  faceDatumA?: readonly WallSlabSupportSegment[]
  faceDatumB?: readonly WallSlabSupportSegment[]
  nearbyWallIds?: readonly string[]
  nearbyWallPlans?: readonly Point[][]
  nearbySlabs?: readonly SlabNode[]
  input: RoomWallInput
}
const levelCache = new Map<
  string,
  {
    revision: string
    inputs: RoomWallInput[]
    wallEntries?: Map<string, CachedRoomWallEntry>
  }
>()
const nodeRevisions = new WeakMap<object, number>()
let nextNodeRevision = 0

function dependencyRevision(node: AnyNode | undefined): number | undefined {
  if (!node) return undefined
  let revision = nodeRevisions.get(node)
  if (revision === undefined) {
    revision = ++nextNodeRevision
    nodeRevisions.set(node, revision)
  }
  return revision
}

function sameSegments(
  a: readonly WallSlabSupportSegment[],
  b: readonly WallSlabSupportSegment[],
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (
      x.start !== y.start ||
      x.end !== y.end ||
      x.elevation !== y.elevation ||
      x.endElevation !== y.endElevation
    )
      return false
  }
  return true
}

function samePoints(a: readonly Point[], b: readonly Point[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]![0] !== b[i]![0] || a[i]![1] !== b[i]![1]) return false
  }
  return true
}

function sameNodeArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function documentOpening(node: DoorNode | WindowNode, nodes: Readonly<Record<string, AnyNode>>) {
  const parent = nodes[node.parentId ?? '']
  return (
    !node.source &&
    !node.roofSegmentId &&
    !(node.type === 'window' && node.dormerId) &&
    parent?.type !== 'dormer' &&
    parent?.type !== 'roof-segment' &&
    !(node.type === 'door' && (node.doorCloser || node.doorType === 'garage-rollup')) &&
    !!node.position &&
    !!node.width &&
    !!node.height
  )
}

function wallQualifiesForDocumentGeometry(
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
  buildingTilted: boolean,
  itemCutsWall?: (item: ItemNode, wall: WallNode) => boolean,
): WallSlabSupport | null {
  if (buildingTilted) return null
  if (
    !wall.start ||
    !wall.end ||
    (wall.wallType && wall.wallType !== 'standard') ||
    isCurvedWall(wall) ||
    wall.endHeightOffset ||
    wall.fillToTerrain ||
    wall.underpinning ||
    wall.finishScripts ||
    // Daylight includes trim meshes, both in probes and in the all-height plan projection.
    wall.skirting?.enabled ||
    wall.crown?.enabled ||
    wall.chairRail?.enabled
  )
    return null
  const length = getWallCurveLength(wall)
  if (length < 1e-9) return null
  for (const id of wall.children ?? []) {
    const child = nodes[id]
    if (child?.type === 'item') {
      const manifest = child.source?.manifest
      if (
        itemCutsWall?.(child, wall) ||
        // Wall cutters are omitted from the vertical-footprint manifest; retain its flag too.
        manifest?.cutout ||
        manifest?.cutters?.some(
          (cutter) =>
            resolveCutterHost(
              child,
              cutter.host === 'mounted' ? 'cutout' : `cut:${cutter.host}`,
              nodes,
            )?.id === wall.id,
        )
      )
        return null
    }
    if (child?.type !== 'door' && child?.type !== 'window') continue
    if (
      !documentOpening(child, nodes) ||
      (child.type === 'window' && child.corner) ||
      (child.openingShape && child.openingShape !== 'rectangle')
    )
      return null
    const size = getDoorOpeningSize(child)
    const center = child.position[0] - size.leafOffsetX * openingHostFacing(child)
    if (center - size.width / 2 < 0 || center + size.width / 2 > length) return null
  }
  const support = wallSupportForNodes(wall, nodes)
  for (let i = 0; i < support.baseSegments.length; i++) {
    const span = support.baseSegments[i]!
    if ((span.endElevation ?? span.elevation) !== span.elevation) return null
  }
  for (let i = 0; i < support.faceBottom.a.length; i++) {
    const span = support.faceBottom.a[i]!
    if ((span.endElevation ?? span.elevation) !== span.elevation) return null
  }
  for (let i = 0; i < support.faceBottom.b.length; i++) {
    const span = support.faceBottom.b[i]!
    if ((span.endElevation ?? span.elevation) !== span.elevation) return null
  }
  return support
}

/** A wall and every hosted opening share one input path and its producer readiness. */
export function usesDocumentRoomGeometry(
  node: WallNode | DoorNode | WindowNode,
  nodes: Readonly<Record<string, AnyNode>>,
  itemCutsWall?: (item: ItemNode, wall: WallNode) => boolean,
): boolean {
  const parent = nodes[node.parentId ?? '']
  const wall = node.type === 'wall' ? node : parent
  // An opening without a host wall keeps the mesh path and its readiness wait.
  if (wall?.type !== 'wall') return false
  const level = nodes[wall.parentId ?? '']
  if (level?.type !== 'level') return false
  const buildingId = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>).get(
    level.id,
  )?.buildingId
  const building = nodes[buildingId ?? '']
  const buildingTilted =
    building?.type === 'building' && Boolean(building.rotation[0] || building.rotation[2])
  return wallQualifiesForDocumentGeometry(wall, nodes, buildingTilted, itemCutsWall) !== null
}
export type RoomWallInput = {
  id: string
  footprint: Point[]
  mapFootprints: Point[][]
  baseSpans: { start: number; end: number; elevation: number; face?: 'a' | 'b' }[]
  /** Highest first; sections include the risers between stations and between faces. */
  bodySections: { bottom: number; footprints: Point[][] }[]
  openings: { t0: number; t1: number; sill: number; head: number; band: Point[] }[]
  bottom: number
  top: [number, number]
  wall: WallNode
  /** World XZ translation and yaw, for station queries in the wall's plan frame. */
  frame: [number, number, number]
  revision: string
}

/** The room topology's mitered footprints and the wall builder's cuts, in assembled world space. */
export function roomWallInputs(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
): RoomWallInput[] {
  const walls = levelBoundaries(nodes, levelId).filter(
    (wall): wall is WallNode => wall.type === 'wall' && !!wall.start && !!wall.end,
  )
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const elevation = elevations.get(levelId)
  const building = elevation?.buildingId ? nodes[elevation.buildingId] : undefined
  const [x, y, z] = building?.type === 'building' ? building.position : [0, 0, 0]
  const yaw = building?.type === 'building' ? building.rotation[1] : 0
  const cos = Math.cos(yaw),
    sin = Math.sin(yaw)
  const base = y! + (elevation?.baseY ?? 0)
  const dependencies: AnyNode[] = [...queryNodes(nodes, { type: 'site' })]
  // Wall tops also depend on the upper storey's occupied footprint, including its
  // walls, zones and ceilings, and on legacy levels linked through building.children.
  const above = getLevelAbove(levelId, nodes as Record<AnyNodeId, AnyNode>)
  for (const id of [levelId, above?.id]) {
    if (!id) continue
    dependencies.push(nodes[id]!)
    dependencies.push(
      ...queryNodes(nodes, {
        type: ['wall', 'slab', 'zone', 'ceiling', 'separator'],
        parentId: id,
      }),
    )
  }
  // Bound walls can clamp at a distant level and host openings on intermediate floors.
  const verticalSources = walls.some((wall) => wall.top)
    ? [
        building,
        ...queryNodes(nodes, { type: 'site' }),
        ...queryNodes(nodes, { type: 'level' })
          .filter((level) => elevations.get(level.id)?.buildingId === elevation?.buildingId)
          .flatMap((level) => [
            level,
            ...queryNodes(nodes, {
              type: ['wall', 'slab', 'zone', 'ceiling', 'separator'],
              parentId: level.id,
            }),
          ]),
      ]
    : []
  const sources = [
    ...new Set([
      building,
      ...dependencies,
      ...walls,
      ...verticalSources,
      ...walls.flatMap((wall) => (wall.children ?? []).map((id) => nodes[id])),
    ]),
  ]
  // Immutable document identities are revision keys: do not serialize level child lists,
  // terrain grids or item manifests on an opening edit. Mutable headless records use values.
  const revision = JSON.stringify([
    base,
    nodeRecordVersion(nodes) === undefined ? sources : sources.map(dependencyRevision),
  ])
  const cached = levelCache.get(levelId)
  if (cached?.revision === revision) return cached.inputs

  const level = nodes[levelId]
  if (level?.type !== 'level') {
    const empty: RoomWallInput[] = []
    levelCache.set(levelId, { revision, inputs: empty })
    return empty
  }
  const buildingTilted =
    building?.type === 'building' && Boolean(building.rotation[0] || building.rotation[2])
  const miters = getCachedLevelMiters(levelId, walls)
  const immutable = isImmutableNodeRecord(nodes)
  const verticalRevision = immutable
    ? JSON.stringify(verticalSources.map(dependencyRevision))
    : undefined
  const prevWallEntries = immutable ? cached?.wallEntries : undefined
  const nextWallEntries = immutable ? new Map<string, CachedRoomWallEntry>() : undefined

  let coveringContext: object | null = null
  let wallBounds: WallBoundsEntry[] | null = null
  let slabBounds: SlabBoundsEntry[] | null = null
  const planByWallId = immutable ? new Map<string, Point[]>() : null
  const getPlan = (w: WallNode): Point[] => {
    if (planByWallId) {
      let pts = planByWallId.get(w.id)
      if (!pts) {
        pts = getWallPlanFootprint(w, miters).map((p): Point => [p.x, p.y])
        planByWallId.set(w.id, pts)
      }
      return pts
    }
    return getWallPlanFootprint(w, miters).map((p): Point => [p.x, p.y])
  }

  if (immutable) {
    coveringContext = getCoveringSlabContextToken(levelId, nodes as Record<AnyNodeId, AnyNode>)
    const levelSlabs = queryNodes<SlabNode>(nodes, { type: 'slab', parentId: levelId })

    wallBounds = new Array<WallBoundsEntry>(walls.length)
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i]!
      const pts = getPlan(w)
      let minX = Infinity
      let maxX = -Infinity
      let minZ = Infinity
      let maxZ = -Infinity
      for (let j = 0; j < pts.length; j++) {
        const pt = pts[j]!
        if (pt[0] < minX) minX = pt[0]
        if (pt[0] > maxX) maxX = pt[0]
        if (pt[1] < minZ) minZ = pt[1]
        if (pt[1] > maxZ) maxZ = pt[1]
      }
      const pad = 1e-3
      wallBounds[i] = {
        wall: w,
        minX: minX - pad,
        maxX: maxX + pad,
        minZ: minZ - pad,
        maxZ: maxZ + pad,
      }
    }

    slabBounds = []
    for (let i = 0; i < levelSlabs.length; i++) {
      const s = levelSlabs[i]!
      if (s.support === 'open' || s.polygon.length < 3) continue
      let minX = Infinity
      let maxX = -Infinity
      let minZ = Infinity
      let maxZ = -Infinity
      for (let j = 0; j < s.polygon.length; j++) {
        const pt = s.polygon[j]!
        if (pt[0] < minX) minX = pt[0]
        if (pt[0] > maxX) maxX = pt[0]
        if (pt[1] < minZ) minZ = pt[1]
        if (pt[1] > maxZ) maxZ = pt[1]
      }
      slabBounds.push({ slab: s, minX, maxX, minZ, maxZ })
    }
  }

  const inputs: RoomWallInput[] = []
  for (let wIndex = 0; wIndex < walls.length; wIndex++) {
    const wall = walls[wIndex]!
    const wallLevel = nodes[wall.parentId ?? '']
    if (wallLevel?.type !== 'level') continue
    const base = y! + (elevations.get(wallLevel.id)?.baseY ?? 0)
    const wallVerticalRevision = wall.top ? verticalRevision : undefined
    const support = wallQualifiesForDocumentGeometry(wall, nodes, buildingTilted)
    if (!support) continue

    const plan = getPlan(wall)
    const childIds = wall.children ?? []
    const childNodes = immutable ? childIds.map((id) => nodes[id]) : undefined
    let hasOpenings = false
    for (let i = 0; i < childIds.length; i++) {
      const child = immutable ? childNodes![i] : nodes[childIds[i]!]
      if (child?.type === 'door' || child?.type === 'window') {
        hasOpenings = true
        break
      }
    }

    let nearbyWallIds: string[] | undefined
    let nearbyWallPlans: Point[][] | undefined
    let nearbySlabs: SlabNode[] | undefined
    if (immutable && hasOpenings && wallBounds && slabBounds) {
      const selfBounds = wallBounds[wIndex]!
      nearbyWallIds = []
      nearbyWallPlans = []
      for (let i = 0; i < wallBounds.length; i++) {
        if (i === wIndex) continue
        const other = wallBounds[i]!
        if (
          other.maxX < selfBounds.minX ||
          other.minX > selfBounds.maxX ||
          other.maxZ < selfBounds.minZ ||
          other.minZ > selfBounds.maxZ
        )
          continue
        nearbyWallIds.push(other.wall.id)
        nearbyWallPlans.push(getPlan(other.wall))
      }
      nearbySlabs = []
      for (let i = 0; i < slabBounds.length; i++) {
        const sb = slabBounds[i]!
        if (
          sb.maxX < selfBounds.minX ||
          sb.minX > selfBounds.maxX ||
          sb.maxZ < selfBounds.minZ ||
          sb.minZ > selfBounds.maxZ
        )
          continue
        nearbySlabs.push(sb.slab)
      }
    }

    const prev = prevWallEntries?.get(wall.id)
    if (
      prev &&
      prev.wall === wall &&
      prev.frame[0] === x! &&
      prev.frame[1] === z! &&
      prev.frame[2] === yaw &&
      prev.base === base &&
      prev.levelHeight === wallLevel.height &&
      prev.coveringContext === coveringContext &&
      prev.verticalRevision === wallVerticalRevision &&
      prev.hasOpenings === hasOpenings &&
      prev.supportElevation === support.elevation &&
      prev.supportBaseElevation === support.baseElevation &&
      sameNodeArray(prev.children, childNodes!) &&
      samePoints(prev.plan, plan) &&
      sameSegments(prev.baseSegments, support.baseSegments) &&
      sameSegments(prev.faceBottomA, support.faceBottom.a) &&
      sameSegments(prev.faceBottomB, support.faceBottom.b)
    ) {
      let openingsMatch = true
      if (hasOpenings) {
        openingsMatch =
          sameSegments(prev.faceDatumA!, support.faceDatum.a) &&
          sameSegments(prev.faceDatumB!, support.faceDatum.b) &&
          sameNodeArray(prev.nearbySlabs!, nearbySlabs!) &&
          sameNodeArray(prev.nearbyWallIds!, nearbyWallIds!) &&
          prev.nearbyWallPlans!.every((p, idx) => samePoints(p, nearbyWallPlans![idx]!))
      }
      if (openingsMatch) {
        nextWallEntries!.set(wall.id, prev)
        inputs.push(prev.input)
        continue
      }
    }

    const length = getWallCurveLength(wall)
    const angle = Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
    const wc = Math.cos(angle),
      ws = Math.sin(angle)
    // Extrusion stores wall-local vertices in Float32. Preserve its edge-cell decisions.
    const toLocal = ([px, pz]: Point): Point => {
      const dx = px - wall.start[0],
        dz = pz - wall.start[1]
      return [Math.fround(dx * wc + dz * ws), Math.fround(-dx * ws + dz * wc)]
    }
    const localToWorld = ([lx, lz]: Point): Point => {
      const qx = wall.start[0] + lx * wc - lz * ws,
        qz = wall.start[1] + lx * ws + lz * wc
      return [x! + qx * cos + qz * sin, z! - qx * sin + qz * cos]
    }
    const toWorld = (point: Point): Point => localToWorld(toLocal(point))
    const footprint = plan.map(toWorld)
    const topElevation =
      prev &&
      prev.wall === wall &&
      prev.levelHeight === wallLevel.height &&
      prev.coveringContext === coveringContext &&
      prev.verticalRevision === wallVerticalRevision &&
      prev.supportElevation === support.elevation
        ? prev.topElevation
        : getWallTop(wall, wallLevel.id, nodes as Record<AnyNodeId, AnyNode>, support.elevation, 0)
    const openingBands: Point[][] = []
    const openings = childIds.flatMap((id) => {
      const opening = nodes[id]
      if (opening?.type !== 'door' && opening?.type !== 'window') return []
      const cut = getOpeningWallCut(wall, opening, nodes, support, miters)
      const size = getDoorOpeningSize(opening)
      const center = opening.position[0] - size.leafOffsetX * openingHostFacing(opening)
      const heights = wallGeometryHeights(
        {
          kind: 'opening',
          opening,
          datum: cut.datum,
          bottom: cut.bottom,
          top: topElevation - support.elevation,
        },
        support.elevation,
        base,
      )
      openingBands.push(cut.band.map(toLocal))
      return [
        {
          t0: Math.fround(center - size.width / 2) / length,
          t1: Math.fround(center + size.width / 2) / length,
          band: cut.band.map(toWorld),
          sill: heights.worldBottom,
          head: heights.worldTop,
        },
      ]
    })
    const faceBase =
      !sameSegments(support.faceBottom.a, support.baseSegments) ||
      !sameSegments(support.faceBottom.b, support.baseSegments)
    const profiles = faceBase
      ? [
          ...support.faceBottom.a.map((span) => ({ ...span, face: 'a' as const })),
          ...support.faceBottom.b.map((span) => ({ ...span, face: 'b' as const })),
        ]
      : support.baseSegments.map((span) => ({ ...span, face: undefined }))
    const baseElevation = Math.min(
      support.elevation,
      ...(faceBase ? profiles.map((span) => span.elevation) : [support.baseElevation]),
    )
    const prism = wallGeometryHeights(
      { kind: 'prism', bottom: baseElevation, top: topElevation },
      support.elevation,
      base,
    )
    const bottom = prism.worldBottom
    const top: [number, number] = [prism.worldTop, prism.worldTop]
    const baseCuts = profiles.map(({ start, end, elevation, face }) => {
      const segmentElevation = Math.min(elevation, face ? topElevation : support.elevation)
      return {
        start,
        end,
        face,
        active: segmentElevation - baseElevation > 1e-6 && end - start > 1e-7,
        heights: wallGeometryHeights(
          { kind: 'base-cutout', bottom: baseElevation, top: segmentElevation },
          support.elevation,
          base,
        ),
      }
    })
    const baseSpans = baseCuts.map(({ start, end, face, active, heights }) => ({
      start,
      end,
      face,
      elevation: active ? heights.worldTop : bottom,
    }))
    // Match generateExtrudedWall's half-body cutters, including endpoint extensions.
    // Cutting the sections also exposes step risers: testing only the outer faces misses them.
    const halfWidth = Math.max(getWallThickness(wall) * 2, 0.2)
    const center = getWallBodyCenterOffset(wall)
    const cuts = baseCuts
      .filter((span) => span.active)
      .map((span) => {
        const start = Math.max(0, span.start),
          end = Math.min(1, span.end)
        const from = start * length - (start <= 1e-7 ? halfWidth : 0)
        const to = end * length + (end >= 1 - 1e-7 ? halfWidth : 0)
        const left = span.face === 'b' ? center : halfWidth
        const right = span.face === 'a' ? center : -halfWidth
        const ring: Point[] = [
          [from, left],
          [to, left],
          [to, right],
          [from, right],
        ]
        return {
          elevation: span.heights.worldTop,
          ring: ring.map(([x, z]): Point => [Math.fround(x), Math.fround(z)]),
        }
      })
    const localPlan = plan.map(toLocal)
    const localSectionAt = (height: number) => {
      const active = cuts.filter((cut) => cut.elevation > height)
      if (!active.length) return [localPlan]
      return clipping
        .difference([localPlan], ...active.map((cut) => [cut.ring]))
        .map(([outer]) => outer!.slice(0, -1))
    }
    const worldRings = (rings: Point[][]) =>
      rings.map((ring) => ring.map(([x, z]) => localToWorld([Math.fround(x), Math.fround(z)])))
    const sectionAt = (height: number) => worldRings(localSectionAt(height))
    const bodySections = [...new Set([bottom, ...cuts.map((cut) => cut.elevation)])]
      .filter((height) => height < Math.max(...top))
      .sort((a, b) => b - a)
      .map((bottom) => ({ bottom, footprints: sectionAt(bottom) }))
    let mapFootprints = bottom >= Math.max(...top) ? [] : sectionAt(Math.max(...top) - 1e-9)
    // A raised doorway can reach the top, leaving no lintel to project into the room map.
    if (mapFootprints.length && openings.some((opening) => opening.head >= Math.max(...top))) {
      const heights = [
        ...new Set([
          bottom,
          ...top,
          ...cuts.map((cut) => cut.elevation),
          ...openings.flatMap((opening) => [opening.sill, opening.head]),
        ]),
      ]
        .filter((height) => height >= bottom && height <= Math.max(...top))
        .sort((a, b) => a - b)
      const projections: clipping.Polygon[] = []
      for (const [index, height] of heights.entries()) {
        const next = heights[index + 1]
        if (next === undefined) continue
        const mid = (height + next) / 2
        const bands = openings.flatMap((opening, index) =>
          opening.sill <= mid && opening.head >= mid ? [[openingBands[index]!]] : [],
        )
        for (const ring of localSectionAt(mid)) {
          projections.push(...(bands.length ? clipping.difference([ring], ...bands) : [[ring]]))
        }
      }
      mapFootprints = projections.length
        ? worldRings(clipping.union(projections).map(([outer]) => outer!.slice(0, -1)))
        : []
    }
    const frame: RoomWallInput['frame'] = [x!, z!, yaw]
    const input: RoomWallInput = {
      id: wall.id,
      footprint,
      mapFootprints,
      baseSpans,
      bodySections,
      openings,
      bottom,
      top,
      wall,
      frame,
      revision: JSON.stringify([footprint, baseSpans, bodySections, openings, bottom, top]),
    }
    inputs.push(input)
    if (nextWallEntries) {
      nextWallEntries.set(wall.id, {
        wall,
        children: childNodes!,
        frame,
        base,
        levelHeight: wallLevel.height,
        coveringContext,
        verticalRevision: wallVerticalRevision,
        plan,
        topElevation,
        supportElevation: support.elevation,
        supportBaseElevation: support.baseElevation,
        baseSegments: support.baseSegments,
        faceBottomA: support.faceBottom.a,
        faceBottomB: support.faceBottom.b,
        hasOpenings,
        ...(hasOpenings
          ? {
              faceDatumA: support.faceDatum.a,
              faceDatumB: support.faceDatum.b,
              nearbyWallIds,
              nearbyWallPlans,
              nearbySlabs,
            }
          : {}),
        input,
      })
    }
  }
  levelCache.set(levelId, { revision, inputs, wallEntries: nextWallEntries })
  if (levelCache.size > 128) {
    const oldest = levelCache.keys().next().value!
    levelCache.delete(oldest)
  }
  return inputs
}

/** Parametric station at a world-space point, including curved walls. */
export function roomWallStation(input: RoomWallInput, x: number, z: number): number {
  const [tx, tz, yaw] = input.frame
  const cos = Math.cos(yaw),
    sin = Math.sin(yaw)
  const point: Point = [(x - tx) * cos - (z - tz) * sin, (x - tx) * sin + (z - tz) * cos]
  if (isCurvedWall(input.wall)) return getWallCurveStationAtPoint(input.wall, point)
  const { start, end } = input.wall
  const dx = end[0] - start[0],
    dz = end[1] - start[1]
  // Miters can extend beyond an endpoint; a cut ending there does not remove that extension.
  return ((point[0] - start[0]) * dx + (point[1] - start[1]) * dz) / (dx * dx + dz * dz)
}

import clipping from 'polygon-clipping'
