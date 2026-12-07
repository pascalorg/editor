import {
  type AnyNode,
  resolveStairRailPaths,
  type StairNode,
  type StairSegmentNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { mergeGuardBoxes } from './baluster-geometry'
import { balusterGuardRails, buildBalusterGuard } from './baluster-guard'
import { boardsGuardRails, buildBoardsGuard } from './boards-guard'
import { stairBufferGeometry } from './buffer-geometry'
import { buildCableGuard, cableGuardRails } from './cable-guard'
import {
  barBox,
  GUARD_PICKET_PITCH,
  GUARD_POST_SPACING,
  type GuardBox,
  type GuardRail,
} from './guard-path'
import { buildPostAndRailGuard, postAndRailGuardRails } from './post-and-rail-guard'
import { buildStairRailPaths, distance3, toWorldRailPoint } from './shape-recipe'

export type RailPiece = { geometry: THREE.BufferGeometry; matrix: THREE.Matrix4; name: string }
function guardName(stair: StairNode) {
  return `stair-railing-${stair.railingStyle === 'post-and-rail' ? 'post-and-rail' : stair.railingStyle === 'cable' ? 'cable' : stair.railingStyle === 'boards' ? 'boards' : 'baluster'}`
}
function guardGeometry(
  points: [number, number, number][],
  stair: StairNode,
  topPost: boolean,
  reach: number,
) {
  const common = {
    railHeight: stair.railingHeight ?? 0.92,
    postSpacing: GUARD_POST_SPACING,
    postThrough: stair.railingPostThrough === true,
    topPost,
    reach,
  }
  return mergeGuardBoxes(
    stair.railingStyle === 'post-and-rail'
      ? buildPostAndRailGuard(points, common)
      : stair.railingStyle === 'cable'
        ? buildCableGuard(points, common)
        : stair.railingStyle === 'boards'
          ? buildBoardsGuard(points, common)
          : buildBalusterGuard(points, { ...common, pickets: GUARD_PICKET_PITCH }),
  )
}
export function buildLegacyStairRailings(
  stair: StairNode,
  resolvedStair: StairNode,
  segments: StairSegmentNode[],
  nodes: Record<string, AnyNode>,
): RailPiece[] {
  const railPaths = buildStairRailPaths(segments, stair.railingMode ?? 'none')
    .map((path, i) => ({
      ...path,
      connectFromPrevious: path.connectFromPrevious && segments[i - 1]?.visible !== false,
    }))
    .filter((path) => path.layout.segment.visible !== false)
  const railHeight = stair.railingHeight ?? 0.92
  const style = stair.railingStyle ?? 'balusters'
  // Every style — balusters, post-and-rail, cable and the board-infill deck
  // guard — is a merged `GuardMesh` built on the shared path chassis, so each
  // reads as one coherent guard across straight, chained, winder, curved and
  // spiral layouts.

  if (stair.destinationSurfaceId || (stair.railingMode ?? 'none') === 'none') {
    return []
  }

  if (stair.stairType === 'curved' || stair.stairType === 'spiral') {
    return resolveStairRailPaths(resolvedStair, nodes, stair.railingMode ?? 'none').flatMap(
      (path) => {
        const geometry = guardGeometry(
          path.points,
          stair,
          stair.railingTopPost !== false,
          stair.railingTopReach ?? 0,
        )
        return geometry
          ? [
              {
                geometry: stairBufferGeometry(geometry),
                name: guardName(stair),
                matrix: new THREE.Matrix4(),
              },
            ]
          : []
      },
    )
  }
  if (railPaths.length === 0) {
    return []
  }

  // `topPost`/`reach` describe the top of the whole stair, so they apply only
  // to the flight whose guard reaches the highest point; the rest keep their
  // newel at the junction with the next flight.
  const topY = Math.max(
    ...railPaths.flatMap((segmentPath) =>
      segmentPath.sidePaths.map(
        (sidePath) =>
          segmentPath.layout.elevation + Math.max(...sidePath.points.map((point) => point[1])),
      ),
    ),
  )

  // The rails bridging consecutive flights, as metre-UV boxes in the stair's
  // local frame, merged into one mesh (E-009) like the per-flight guards. The
  // bridge carries the same rails as the guard style it joins.
  const connectorRails: GuardRail[] =
    style === 'post-and-rail'
      ? postAndRailGuardRails(railHeight)
      : style === 'cable'
        ? cableGuardRails(railHeight)
        : style === 'boards'
          ? boardsGuardRails(railHeight)
          : balusterGuardRails(railHeight)
  const connectorBoxes = railPaths.slice(1).flatMap((segmentPath, index) => {
    const previousPath = railPaths[index]
    if (!(previousPath && segmentPath.connectFromPrevious)) return []
    if (previousPath.layout.segment.segmentType === 'landing') return []
    if (segmentPath.layout.segment.segmentType === 'landing') return []
    return segmentPath.sidePaths.flatMap((sidePath) => {
      const currentPoint = sidePath.points[0]
      if (!currentPoint) return []
      const currentWorldPoint = toWorldRailPoint(segmentPath.layout, currentPoint)
      const previousSidePath = [...previousPath.sidePaths]
        .map((entry) => {
          const lastPoint = entry.points[entry.points.length - 1]
          return {
            entry,
            distance: lastPoint
              ? distance3(toWorldRailPoint(previousPath.layout, lastPoint), currentWorldPoint)
              : Number.POSITIVE_INFINITY,
          }
        })
        .sort((left, right) => left.distance - right.distance)[0]?.entry
      const previousPoint = previousSidePath?.points.length
        ? previousSidePath.points[previousSidePath.points.length - 1]
        : null
      if (!previousPoint) return []
      const previousWorldPoint = toWorldRailPoint(previousPath.layout, previousPoint)
      return connectorRails
        .map((rail) =>
          barBox(
            [previousWorldPoint[0], previousWorldPoint[1] + rail.y, previousWorldPoint[2]],
            [currentWorldPoint[0], currentWorldPoint[1] + rail.y, currentWorldPoint[2]],
            rail.across,
            rail.vertical,
          ),
        )
        .filter((box): box is GuardBox => box !== null)
    })
  })

  const result: RailPiece[] = []
  for (const path of railPaths) {
    const matrix = new THREE.Matrix4().compose(
      new THREE.Vector3(path.layout.center[0], path.layout.elevation, path.layout.center[1]),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), path.layout.rotation),
      new THREE.Vector3(1, 1, 1),
    )
    for (const side of path.sidePaths) {
      const points = side.points.map((p) => [p[2], p[1], p[0]] as [number, number, number])
      const terminal = path.layout.elevation + Math.max(...points.map((p) => p[1])) >= topY - 1e-4
      const oriented =
        terminal && (points[0]?.[1] ?? 0) > (points.at(-1)?.[1] ?? 0)
          ? [...points].reverse()
          : points
      const geometry = guardGeometry(
        oriented,
        stair,
        terminal ? stair.railingTopPost !== false : true,
        terminal ? (stair.railingTopReach ?? 0) : 0,
      )
      if (geometry)
        result.push({ geometry: stairBufferGeometry(geometry), matrix, name: guardName(stair) })
    }
  }
  const connectors = mergeGuardBoxes(connectorBoxes)
  if (connectors)
    result.push({
      geometry: stairBufferGeometry(connectors),
      matrix: new THREE.Matrix4(),
      name: 'stair-railing-baluster',
    })
  return result
}
