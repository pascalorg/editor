import { queryNodes } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode, AnyNodeId, DoorNode, ItemNode, WallNode, WindowNode } from '../schema'
import { getLevelAbove, getLevelElevations, getWallTop } from '../services/storey'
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
const levelCache = new Map<string, { revision: string; inputs: RoomWallInput[] }>()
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
  if (building?.type === 'building' && (building.rotation[0] || building.rotation[2])) return false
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
    return false
  const length = getWallCurveLength(wall)
  if (length < 1e-9) return false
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
        return false
    }
    if (child?.type !== 'door' && child?.type !== 'window') continue
    if (
      !documentOpening(child, nodes) ||
      (child.type === 'window' && child.corner) ||
      (child.openingShape && child.openingShape !== 'rectangle')
    )
      return false
    const size = getDoorOpeningSize(child)
    const center = child.position[0] - size.leafOffsetX * openingHostFacing(child)
    if (center - size.width / 2 < 0 || center + size.width / 2 > length) return false
  }
  const support = wallSupportForNodes(wall, nodes)
  return [...support.baseSegments, ...support.faceBottom.a, ...support.faceBottom.b].every(
    (span) => (span.endElevation ?? span.elevation) === span.elevation,
  )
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
  const walls = queryNodes<WallNode>(nodes, { type: 'wall', parentId: levelId }).filter(
    (wall) => wall.start && wall.end,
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
  const sources = [
    building,
    ...dependencies,
    ...walls.flatMap((wall) => (wall.children ?? []).map((id) => nodes[id])),
  ]
  // Immutable document identities are revision keys: do not serialize level child lists,
  // terrain grids or item manifests on an opening edit. Mutable headless records use values.
  const revision = JSON.stringify([
    base,
    nodeRecordVersion(nodes) === undefined ? sources : sources.map(dependencyRevision),
  ])
  const cached = levelCache.get(levelId)
  if (cached?.revision === revision) return cached.inputs
  const miters = getCachedLevelMiters(levelId, walls)
  const inputs = walls
    .filter((wall) => usesDocumentRoomGeometry(wall, nodes))
    .map((wall) => {
      const support = wallSupportForNodes(wall, nodes)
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
      const plan = getWallPlanFootprint(wall, miters).map((p): Point => [p.x, p.y])
      const footprint = plan.map(toWorld)
      const topElevation = getWallTop(
        wall,
        levelId,
        nodes as Record<AnyNodeId, AnyNode>,
        support.elevation,
        0,
      )
      const openingBands: Point[][] = []
      const openings = (wall.children ?? []).flatMap((id) => {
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
      const faceBase = [support.faceBottom.a, support.faceBottom.b].some(
        (spans) => JSON.stringify(spans) !== JSON.stringify(support.baseSegments),
      )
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
      return {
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
    })
  levelCache.set(levelId, { revision, inputs })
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
