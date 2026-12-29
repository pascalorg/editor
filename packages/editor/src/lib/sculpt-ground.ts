import {
  type AnyNode,
  type AnyNodeId,
  commitTerrainField,
  createTerrainField,
  DEFAULT_TERRAIN_SPACING,
  type DocumentTx,
  fieldExtentForSite,
  isDatumField,
  persistedTerrainFieldOf,
  planTerrainTileChanges,
  pointInPolygon2D,
  resolveSiteTerrainVersion,
  type SiteNode,
  type TerrainField,
  terrainEditField,
  terrainTilesOf,
} from '@pascal-app/core'

type Nodes = Readonly<Record<string, AnyNode>>
/** The scene writes a sculpt makes: the scene store and a gesture's transaction both take them. */
type GroundWriter = Pick<DocumentTx, 'applyNodeChanges'>

/** How a lot's ground is sculpted: as its own heightfield, or as tiles over it. */
export type SculptGround = {
  /** Metres between the samples a brush moves. */
  readonly spacing: number
  /** The lot needs more samples than a brush can hold. */
  readonly tooLarge: boolean
  /** Whether there is sculpting to clear. */
  readonly sculpted: boolean
  /** What the ground is read from: another value means it changed under a stroke. */
  readonly source: unknown
  /** The lattice a stroke works on, holding the ground as it is. Only where it is not too large. */
  field(): TerrainField
  /** The whole lattice at one stored height. */
  level(field: TerrainField, height: number): Int16Array
  write(writer: GroundWriter, before: TerrainField, after: TerrainField): void
  clear(writer: GroundWriter): void
}

function heightfieldGround(site: SiteNode): SculptGround {
  return {
    // Spacing, not the field: the panel asks on every render, and a field is up to 257² samples.
    spacing: site.terrain?.spacing ?? fieldExtentForSite(site).spacing,
    tooLarge: false,
    sculpted: site.terrain !== undefined,
    source: site.terrain,
    field: () => persistedTerrainFieldOf(site) ?? createTerrainField(fieldExtentForSite(site)),
    // The padded extent too, so the property line stays on level ground.
    level: (field, height) => new Int16Array(field.heights.length).fill(height),
    // Ground back at the datum is stored as none, as if it had never been touched.
    write: (writer, _before, after) =>
      writer.applyNodeChanges(
        terrainUpdate(site, isDatumField(after) ? undefined : commitTerrainField(after)),
      ),
    clear: (writer) => writer.applyNodeChanges(terrainUpdate(site, undefined)),
  }
}

const terrainUpdate = (site: SiteNode, terrain: SiteNode['terrain']) => ({
  update: [{ id: site.id as AnyNodeId, data: { terrain } }],
})

const MAX_SCULPT_SAMPLES = 1_000_000
/** What the smoothing passes read past the last sample a brush moves. */
const SCULPT_HALO_M = 4

function tiledGround(site: SiteNode, nodes: Nodes): SculptGround {
  const spacing = DEFAULT_TERRAIN_SPACING
  const xs = site.polygon.points.map(([x]) => x)
  const zs = site.polygon.points.map(([, z]) => z)
  const bounds = {
    minX: Math.min(...xs) - SCULPT_HALO_M,
    minZ: Math.min(...zs) - SCULPT_HALO_M,
    maxX: Math.max(...xs) + SCULPT_HALO_M,
    maxZ: Math.max(...zs) + SCULPT_HALO_M,
  }
  const samples =
    (Math.ceil(bounds.maxX / spacing) - Math.floor(bounds.minX / spacing) + 1) *
    (Math.ceil(bounds.maxZ / spacing) - Math.floor(bounds.minZ / spacing) + 1)
  const fits = Number.isFinite(samples) && samples > 0 && samples <= MAX_SCULPT_SAMPLES
  const tiles = terrainTilesOf(site, nodes)
  return {
    spacing,
    tooLarge: !fits,
    sculpted: tiles.length > 0,
    source: persistedTerrainFieldOf(site, nodes),
    field: () => terrainEditField(site, nodes, bounds),
    // The land past the lot is its own: only what is inside the property line is levelled.
    level: (field, height) =>
      field.heights.map((current, i) => {
        const x = field.origin[0] + (i % field.cols) * field.spacing
        const z = field.origin[1] + Math.floor(i / field.cols) * field.spacing
        return pointInPolygon2D([x, z], site.polygon.points, { includeBoundary: true })
          ? height
          : current
      }),
    write: (writer, before, after) => {
      const { create = [], update = [] } = planTerrainTileChanges(site, nodes, before, after)
      if (create.length + update.length === 0) return
      writer.applyNodeChanges({
        create: create.map(({ node }) => ({ node, parentId: site.id as AnyNodeId })),
        update: update.map(({ id, data }) => ({ id: id as AnyNodeId, data })),
      })
    },
    clear: (writer) =>
      writer.applyNodeChanges({ delete: tiles.map((tile) => tile.id as AnyNodeId) }),
  }
}

export function sculptGroundOf(site: SiteNode, nodes: Nodes): SculptGround {
  return resolveSiteTerrainVersion(site, nodes) === 2
    ? tiledGround(site, nodes)
    : heightfieldGround(site)
}
