import { z } from 'zod'
import { refuse } from '../agent-tools/refusal'
import { describeTerrainUnderHouseTool } from '../agent-tools/terrain'
import { connectedHouseFootprint } from '../lib/house-footprint'
import { terrainBreakFacts } from '../lib/terrain-break-observed'
import { terrainBreaksOf } from '../lib/terrain-break-query'
import { heightAt, type TerrainField } from '../lib/terrain-field'
import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, ZoneNode } from '../schema'
import { polygonArea, type Vec2 } from '../services/plan-geometry'
import { getLevelElevations } from '../services/storey'
import {
  FLAT_GROUND_NOTE,
  flatFieldOver,
  footprintOf,
  gridFor,
  groundOf,
  interiorSamples,
  parseInput,
  polygonEdges,
  samplingOf,
  segmentPoints,
  segmentSteps,
} from './terrain'
import type { AgentOperation, SceneNodes } from './types'
import {
  type SlabSurface,
  slabSurfaces,
  UNGUARDED_DROP_THRESHOLD_M,
} from './unguarded-drop-observations'

const underHouseInput = z.strictObject(describeTerrainUnderHouseTool.input)

/** A Boolean ring may repeat its first corner at the end; drop the repeat. */
function openRing(ring: Vec2[]): Vec2[] {
  const first = ring[0]
  const last = ring[ring.length - 1]
  return first && last && ring.length > 1 && first[0] === last[0] && first[1] === last[1]
    ? ring.slice(0, -1)
    : ring
}

/** The footprint's slab area: every solid piece, holes subtracted. */
function slabAreaM2(surface: SlabSurface): number {
  return surface.solid.reduce(
    (total, polygon) =>
      total +
      Math.abs(polygonArea(openRing(polygon.outer))) -
      polygon.holes.reduce((sum, hole) => sum + Math.abs(polygonArea(openRing(hole))), 0),
    0,
  )
}

export function houseLevelId(
  nodes: SceneNodes,
  surfaces: SlabSurface[],
  requested: string | undefined,
): string | undefined {
  if (requested !== undefined) {
    const node = nodes[requested]
    if (!node) refuse('level_not_found', `No node ${requested} in the scene.`)
    if (node.type !== 'level') refuse('not_a_level', `Node ${requested} is not a level.`)
    return requested
  }
  const elevations = getLevelElevations(nodes as Record<string, AnyNode>)
  return surfaces
    .map((surface) => surface.levelId)
    .sort(
      (a, b) =>
        (elevations.get(a)?.baseY ?? Infinity) - (elevations.get(b)?.baseY ?? Infinity) ||
        a.localeCompare(b),
    )[0]
}

/**
 * The level's largest slab, ranked by the slab's total area — ranking the
 * solid pieces instead would let a smaller intact slab outrank a larger slab
 * a through-cut happened to split, and the answer would silently describe
 * the wrong house. A largest slab in several pieces has no single footprint
 * outline to report, so it is refused rather than truncated to one piece.
 */
export function largestSlabOn(surfaces: SlabSurface[], levelId: string | undefined): SlabSurface {
  const onLevel = surfaces
    .filter((surface) => surface.levelId === levelId)
    .sort((a, b) => slabAreaM2(b) - slabAreaM2(a))
  const chosen = onLevel[0]
  if (!chosen || levelId === undefined)
    refuse('footprint_empty', 'No slab footprint on the level to measure the ground under.')
  if (chosen.solid.length > 1)
    refuse(
      'disconnected_footprint',
      `Slab ${chosen.slab.id} is the largest on the level but lies in ${chosen.solid.length} disconnected pieces; there is no single footprint to measure under.`,
    )
  return chosen
}

/** The slab outline in site coordinates, through its building's Y-rotation and offset. */
export function siteFrameFootprint(
  nodes: SceneNodes,
  surface: SlabSurface,
): { footprint: Vec2[]; slabTopM: number } {
  const building = surface.buildingId ? nodes[surface.buildingId] : undefined
  if (building?.type !== 'building')
    refuse('no_building', 'The slab level belongs to no building; its frame is unknown.')
  if (building.rotation[0] || building.rotation[2])
    refuse(
      'building_rotation_unsupported',
      'The building tips out of the site plane; its footprint has no site-frame outline.',
    )
  const ring = surface.solid[0]
  if (!ring)
    refuse('footprint_empty', 'No slab footprint on the level to measure the ground under.')
  const angle = building.rotation[1]
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const footprint = footprintOf(
    openRing(ring.outer).map(([x, z]): [number, number] => [
      cos * x + sin * z + building.position[0],
      -sin * x + cos * z + building.position[2],
    ]),
  )
  return { footprint, slabTopM: building.position[1] + surface.top }
}

export function houseOutline(nodes: SceneNodes, levelId?: string) {
  const surfaces = slabSurfaces(nodes as Record<string, AnyNode>)
  const resolved = houseLevelId(nodes, surfaces, levelId)
  const surface = largestSlabOn(surfaces, resolved)
  const rooms = queryNodes<ZoneNode>(nodes, { type: 'zone', parentId: resolved })
  const { footprint, floorlessRooms } = connectedHouseFootprint(
    surface.solid[0]!,
    rooms,
    surfaces.flatMap((sibling) =>
      sibling !== surface && sibling.levelId === resolved && sibling.slab.plateRole === 'base'
        ? sibling.solid
        : [],
    ),
  )
  if (footprint.length !== 1)
    refuse('disconnected_footprint', 'The house has no single connected footprint to grade.')
  return {
    levelId: resolved as string,
    slabId: surface.slab.id,
    buildingId: surface.buildingId as string,
    ...siteFrameFootprint(
      nodes,
      floorlessRooms.length ? { ...surface, solid: footprint } : surface,
    ),
  }
}

/** Per footprint edge, the largest fall from slab top to terrain along it. */
function edgeDropsOf(field: TerrainField, footprint: Vec2[], slabTopM: number, cellM: number) {
  const edgeHeights: number[] = []
  const dropAtEdges = polygonEdges(footprint).map(([from, to]) => {
    const points = segmentPoints(from, to, segmentSteps(from, to, cellM))
    const heightsM = points.map((point) => heightAt(field, point[0], point[1]))
    edgeHeights.push(...heightsM)
    return { from, to, dropM: slabTopM - Math.min(...heightsM) }
  })
  return { dropAtEdges, edgeHeights }
}

export const describeTerrainUnderHouse: AgentOperation<z.infer<typeof underHouseInput>> = (
  nodes,
  raw,
) => {
  const input = parseInput(underHouseInput, raw)
  const { site, field: persisted } = groundOf(nodes)
  const surfaces = slabSurfaces(nodes as Record<string, AnyNode>)
  const levelId = houseLevelId(nodes, surfaces, input.levelId)
  const surface = largestSlabOn(surfaces, levelId)
  const { footprint, slabTopM } = siteFrameFootprint(nodes, surface)
  const field = persisted ?? flatFieldOver(footprint)
  const cellM = field.spacing
  const interior = interiorSamples(field, footprint, gridFor(footprint, cellM))
  const { dropAtEdges, edgeHeights } = edgeDropsOf(field, footprint, slabTopM, cellM)
  const sampled = [...interior.map((sample) => sample.yM), ...edgeHeights]
  const highestM = Math.max(...sampled)
  const lowestM = Math.min(...sampled)
  return {
    result: {
      levelId,
      slabId: surface.slab.id,
      footprint,
      slabTopM,
      highestM,
      lowestM,
      reliefM: highestM - lowestM,
      breaks: terrainBreaksOf(site, nodes).map((terrainBreak) =>
        terrainBreakFacts(terrainBreak, field),
      ),
      clearanceUnderSlabM: slabTopM - highestM,
      dropAtEdges,
      needsGuardAt: dropAtEdges.filter((edge) => edge.dropM > UNGUARDED_DROP_THRESHOLD_M),
      ...(persisted ? {} : { note: FLAT_GROUND_NOTE }),
      guardAdvisory: {
        advisory: true,
        thresholdM: UNGUARDED_DROP_THRESHOLD_M,
        basis:
          'The same 0.5 m drop threshold verify_scene uses for its unguarded_drop observation. Only the threshold is shared: these edges compare slab top against terrain alone, while verify_scene also accounts for landings, neighbouring surfaces and existing guards, so the two need not flag the same edges.',
        typicalRequirement:
          'A guard is typically required above about 0.76 m (IRC R312); an edge flagged here between the threshold and that height may not need one. Advisory only: nothing is built from this fact.',
      },
      sampling: {
        ...samplingOf(field, 'midpoint_grid_and_boundary', interior.length + edgeHeights.length),
        cellM,
      },
    },
  }
}
