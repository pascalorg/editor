import {
  type AnyNode,
  coveredBelowGradeFootprints,
  persistedTerrainFieldOf,
  type Ring,
  type SiteNode,
  type TerrainField,
  type TerrainTileNode,
  terrainOverFloors,
  terrainTilesOf,
} from '@pascal-app/core'
import {
  type GeometryBounds,
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryInput,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { nodesOfSite } from '@pascal-app/viewer/geometry'
import { openGroundRings } from './open-ground'
import type { RampGroundCut } from './ramp-ground-holes'
import { getRampGroundCuts } from './ramp-ground-holes'
import { getRecessedSlabGroundHoles } from './recessed-slab-ground-holes'
import { getTerrainBreakGround, type TerrainBreakGround } from './terrain-break-split'
import type { TerrainMeshBuffers } from './terrain-geometry'

/** What the mesh of a piece of ground reads, as data: a worker gets it by structured clone. */
export type TerrainGeometryDeps = {
  /** The Site and the tiles, breaks and ramps that shape its ground. */
  nodes: Record<string, AnyNode>
  siteId: string | null
  /** Where the house has the ground open. The ramps among `nodes` open it too. */
  openings: Ring[]
  /** How the ground beside a break is shaded, as the page that asks is set. */
  breakGround: TerrainBreakGround
}

/** Without a Site there is no break, and so no shading to choose. */
const NO_SITE: TerrainGeometryDeps = {
  nodes: {},
  siteId: null,
  openings: [],
  breakGround: 'faceted',
}

export function resolveTerrainGeometryDependenciesForNodes(
  node: Pick<AnyNode, 'parentId'>,
  nodes: Readonly<Record<string, AnyNode>>,
): TerrainGeometryDeps {
  const site = node.parentId ? nodes[node.parentId] : undefined
  if (site?.type !== 'site') return NO_SITE
  const own = nodesOfSite(nodes, site.id) as Record<string, AnyNode>
  const shaping = Object.values(own).filter(
    ({ parentId, type }) =>
      parentId === site.id &&
      (type === 'terrain-tile' || type === 'terrain-break' || type === 'ramp'),
  )
  return {
    nodes: Object.fromEntries([site, ...shaping].map((entry) => [entry.id, entry])),
    siteId: site.id,
    openings: openGroundRings(
      getRecessedSlabGroundHoles(own),
      [...coveredBelowGradeFootprints(own), ...terrainOverFloors(own)],
      site.polygon?.points,
    ),
    breakGround: getTerrainBreakGround(),
  }
}

export type PlainGround = {
  site: SiteNode
  field: TerrainField | null
  tiles: TerrainTileNode[]
  holes: Ring[]
  cuts: RampGroundCut[]
}

const grounds = new WeakMap<TerrainGeometryDeps, PlainGround | null>()

/** The ground those dependencies describe. Every tile and break of a Site is given the same ones. */
export function plainGroundOf(deps: TerrainGeometryDeps): PlainGround | null {
  const known = grounds.get(deps)
  if (known !== undefined) return known
  const site = deps.siteId ? deps.nodes[deps.siteId] : undefined
  let ground: PlainGround | null = null
  if (site?.type === 'site') {
    const cuts = getRampGroundCuts(deps.nodes, site.id)
    ground = {
      site,
      field: persistedTerrainFieldOf(site, deps.nodes),
      tiles: terrainTilesOf(site, deps.nodes),
      holes: [...deps.openings, ...cuts.map(({ ring }) => ring)],
      cuts,
    }
  }
  grounds.set(deps, ground)
  return ground
}

/** The corners the triangles use: a cut leaves those of the ground it took away in the buffers. */
function drawnBounds({ positions, indices }: TerrainMeshBuffers): GeometryBounds {
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (const index of indices)
    for (let axis = 0; axis < 3; axis++) {
      const value = positions[index * 3 + axis]!
      if (value < min[axis]!) min[axis] = value
      if (value > max[axis]!) max[axis] = value
    }
  return [min[0]!, min[1]!, min[2]!, max[0]!, max[1]!, max[2]!]
}

export function plainTerrainPart(
  buffers: TerrainMeshBuffers,
  part: Pick<PlainMeshPart, 'partId' | 'name' | 'materialSlot' | 'side'>,
): PlainMeshPart[] {
  if (!buffers.indices.length) return []
  const { positions, normals, uvs, indices } = buffers
  const plain: PlainMeshPart = {
    ...part,
    surfaceRole: 'floor',
    positions,
    normals,
    uvs,
    indices,
    bounds: drawnBounds(buffers),
    castShadow: !buffers.noShadowCast,
    receiveShadow: true,
  }
  return [{ ...plain, bufferHash: geometryBufferHash(plain) }]
}

export function plainTerrainResult(
  builderId: string,
  input: PlainGeometryInput<AnyNode, JsonValue>,
  parts: PlainMeshPart[],
  materialSlots: MaterialSlotDescriptor[],
): PlainGeometryResult {
  return {
    parts,
    materialSlots,
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId,
      builderVersion: 1,
      detail: input.detail,
      geometry: parts.map(({ bufferHash }) => bufferHash!),
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}
