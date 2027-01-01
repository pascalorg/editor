import {
  createTerrainField,
  decodeTerrainField,
  heightAt,
  normalAt,
  type Ring,
  type SiteNode,
  TERRAIN_TILE_SIZE,
  type TerrainField,
  type TerrainTileNode,
  tileFieldOf,
} from '@pascal-app/core'
import { type GroundCutFaceSpec, rampCutFaces } from './ramp-cut-faces'
import { splitTerrainBreaks, type TerrainBreakGround } from './terrain-break-split'
import { updateSmoothTerrainBreakSurface, updateTerrainBreakSurface } from './terrain-break-surface'
import { buildTerrainMesh, type TerrainMeshBuffers } from './terrain-geometry'
import { cutTerrainHoles } from './terrain-holes'

export type TerrainGroundPatch = { key: string; grid: TerrainField; holes: Ring[] }
export type TerrainGroundBounds = { minX: number; minZ: number; maxX: number; maxZ: number }

const MAX_CONTINUATION_PATCHES = 256

export function terrainGridBoundary(field: TerrainField): Ring {
  const [x, z] = field.origin
  const maxX = x + (field.cols - 1) * field.spacing
  const maxZ = z + (field.rows - 1) * field.spacing
  return [
    [x, z],
    [maxX, z],
    [maxX, maxZ],
    [x, maxZ],
  ]
}

export function needsTerrainContinuation(site: SiteNode): boolean {
  const base = decodeTerrainField(site.terrain)
  if (!base) return false
  const [x, z] = base.origin
  const maxX = x + (base.cols - 1) * base.spacing
  const maxZ = z + (base.rows - 1) * base.spacing
  return site.polygon.points.some(([px, pz]) => px < x || px > maxX || pz < z || pz > maxZ)
}

function gridTouchesBox(
  grid: TerrainField,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  margin = 1,
): boolean {
  const gx0 = grid.origin[0]
  const gz0 = grid.origin[1]
  const gx1 = gx0 + (grid.cols - 1) * grid.spacing
  const gz1 = gz0 + (grid.rows - 1) * grid.spacing
  return (
    gx1 >= minX - margin && gx0 <= maxX + margin && gz1 >= minZ - margin && gz0 <= maxZ + margin
  )
}

export function parseContinuationPatchCoords(key: string): readonly [number, number] | null {
  if (!key.startsWith('continuation:') || key === 'continuation:coarse') return null
  const firstColon = key.indexOf(':')
  const secondColon = key.indexOf(':', firstColon + 1)
  if (secondColon <= firstColon + 1) return null
  const ix = Number(key.slice(firstColon + 1, secondColon))
  const iz = Number(key.slice(secondColon + 1))
  return Number.isInteger(ix) && Number.isInteger(iz) ? [ix, iz] : null
}

/** Legacy keeps its own triangulation; only the land beyond it gets a new grid. */
export function terrainGroundPatches(
  site: SiteNode,
  tiles: readonly TerrainTileNode[],
): TerrainGroundPatch[] {
  const base = decodeTerrainField(site.terrain)
  const tileEntries = tiles.flatMap((tile) => {
    const grid = tileFieldOf(tile)
    return grid ? [{ tile, boundary: terrainGridBoundary(grid) }] : []
  })
  const tileHoles = tileEntries.map(({ boundary }) => boundary)
  const patches: TerrainGroundPatch[] = base
    ? [{ key: 'legacy', grid: base, holes: tileHoles }]
    : []
  const points = site.polygon.points
  if (!points.length) return patches
  const minX = Math.min(...points.map(([x]) => x))
  const maxX = Math.max(...points.map(([x]) => x))
  const minZ = Math.min(...points.map(([, z]) => z))
  const maxZ = Math.max(...points.map(([, z]) => z))
  const baseHole = base ? terrainGridBoundary(base) : null
  const firstX = Math.floor(minX / TERRAIN_TILE_SIZE)
  const firstZ = Math.floor(minZ / TERRAIN_TILE_SIZE)
  const lastX = Math.ceil(maxX / TERRAIN_TILE_SIZE)
  const lastZ = Math.ceil(maxZ / TERRAIN_TILE_SIZE)
  if (
    !Number.isSafeInteger(firstX) ||
    !Number.isSafeInteger(lastX) ||
    !Number.isSafeInteger(firstZ) ||
    !Number.isSafeInteger(lastZ) ||
    (lastX - firstX) * (lastZ - firstZ) > MAX_CONTINUATION_PATCHES
  ) {
    // Render-only fallback: authored geometry stays exact; huge empty context
    // must not allocate a dense half-metre mesh merely because the lot grew.
    const holes = baseHole ? [baseHole, ...tileHoles] : tileHoles
    const grid = createTerrainField({
      origin: [minX, minZ],
      spacing: Math.max(0.5, (maxX - minX) / 64, (maxZ - minZ) / 64),
    })
    return [...patches, { key: 'continuation:coarse', grid, holes }]
  }
  const occupied = new Set(tiles.map((tile) => `${tile.ix},${tile.iz}`))
  for (let iz = firstZ; iz < lastZ; iz++) {
    for (let ix = firstX; ix < lastX; ix++) {
      if (occupied.has(`${ix},${iz}`)) continue
      const originX = ix * TERRAIN_TILE_SIZE
      const originZ = iz * TERRAIN_TILE_SIZE
      const grid = createTerrainField({ origin: [originX, originZ] })
      if (base && gridInside(grid, base)) continue
      const holes: Ring[] = []
      if (
        base &&
        baseHole &&
        gridTouchesBox(
          base,
          originX,
          originZ,
          originX + TERRAIN_TILE_SIZE,
          originZ + TERRAIN_TILE_SIZE,
        )
      ) {
        holes.push(baseHole)
      }
      for (const { tile, boundary } of tileEntries) {
        if (Math.abs(tile.ix - ix) <= 1 && Math.abs(tile.iz - iz) <= 1) holes.push(boundary)
      }
      patches.push({ key: `continuation:${ix}:${iz}`, grid, holes })
    }
  }
  return patches
}

function gridInside(grid: TerrainField, outer: TerrainField): boolean {
  return grid.origin.every((value, axis) => {
    const origin = outer.origin[axis] ?? 0
    const count = axis === 0 ? outer.cols : outer.rows
    const size = axis === 0 ? grid.cols : grid.rows
    return (
      value >= origin && value + (size - 1) * grid.spacing <= origin + (count - 1) * outer.spacing
    )
  })
}

/**
 * The rectangle a live edit field covers, `halo` wider. Outside it a preview is the persisted
 * ground itself, so the start and the end of a stroke change nothing there.
 */
export function terrainFieldBounds(field: TerrainField, halo: number): TerrainGroundBounds {
  return {
    minX: field.origin[0] - halo,
    minZ: field.origin[1] - halo,
    maxX: field.origin[0] + (field.cols - 1) * field.spacing + halo,
    maxZ: field.origin[1] + (field.rows - 1) * field.spacing + halo,
  }
}

/**
 * Whether a mesh can hold a vertex within `reach` of the rectangle: its bounding sphere, in plan.
 * A site of 256 tiles asks every one of them on every dab; all but one or two answer from here.
 */
export function groundMeshInReach(
  sphere: { center: { x: number; z: number }; radius: number } | null,
  bounds: TerrainGroundBounds,
  reach: number,
): boolean {
  if (!sphere || !Number.isFinite(sphere.radius)) return true
  const dx = Math.max(bounds.minX - sphere.center.x, 0, sphere.center.x - bounds.maxX)
  const dz = Math.max(bounds.minZ - sphere.center.z, 0, sphere.center.z - bounds.maxZ)
  return Math.hypot(dx, dz) <= sphere.radius + reach
}

/** Recompute and assign a unit face normal for triangle `(a, b, c)` (vertex offsets into `positions`/`normals`). */
export function writeTriangleFaceNormal(
  positions: Float32Array,
  normals: Float32Array,
  a: number,
  b: number,
  c: number,
): void {
  const ux = (positions[b] ?? 0) - (positions[a] ?? 0)
  const uy = (positions[b + 1] ?? 0) - (positions[a + 1] ?? 0)
  const uz = (positions[b + 2] ?? 0) - (positions[a + 2] ?? 0)
  const vx = (positions[c] ?? 0) - (positions[a] ?? 0)
  const vy = (positions[c + 1] ?? 0) - (positions[a + 1] ?? 0)
  const vz = (positions[c + 2] ?? 0) - (positions[a + 2] ?? 0)
  const nx = uy * vz - uz * vy
  const ny = uz * vx - ux * vz
  const nz = ux * vy - uy * vx
  const length = Math.hypot(nx, ny, nz) || 1
  const nnx = nx / length
  const nny = ny / length
  const nnz = nz / length
  normals[a] = nnx
  normals[a + 1] = nny
  normals[a + 2] = nnz
  normals[b] = nnx
  normals[b + 1] = nny
  normals[b + 2] = nnz
  normals[c] = nnx
  normals[c + 1] = nny
  normals[c + 2] = nnz
}

/** All patches read the same world-space authority, including their shared rim. */
export function updateTerrainGroundMesh(
  buffers: TerrainMeshBuffers,
  field: TerrainField,
  bounds?: TerrainGroundBounds,
): { start: number; count: number } | null {
  if (buffers.terrainBreakSides) {
    if (buffers.terrainBreakGround === 'smooth')
      return updateSmoothTerrainBreakSurface(buffers, field, bounds)
    updateTerrainBreakSurface(buffers, field)
    return { start: 0, count: buffers.positions.length }
  }
  if (buffers.facetedGround) {
    const { positions, normals, indices } = buffers
    const limit = buffers.fixedFrom === undefined ? positions.length : buffers.fixedFrom * 3
    const inBounds = (v3: number) => {
      if (!bounds) return true
      const x = positions[v3] ?? 0
      const z = positions[v3 + 2] ?? 0
      return x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ
    }
    let start = positions.length
    let end = 0
    for (let i = 0; i < indices.length; i += 3) {
      const a = (indices[i] ?? 0) * 3
      const b = (indices[i + 1] ?? 0) * 3
      const c = (indices[i + 2] ?? 0) * 3
      if (a >= limit || b >= limit || c >= limit) continue
      if (!inBounds(a) && !inBounds(b) && !inBounds(c)) continue
      positions[a + 1] = heightAt(field, positions[a] ?? 0, positions[a + 2] ?? 0)
      positions[b + 1] = heightAt(field, positions[b] ?? 0, positions[b + 2] ?? 0)
      positions[c + 1] = heightAt(field, positions[c] ?? 0, positions[c + 2] ?? 0)
      writeTriangleFaceNormal(positions, normals, a, b, c)
      const triMin = Math.min(a, b, c)
      const triMax = Math.max(a, b, c) + 3
      if (triMin < start) start = triMin
      if (triMax > end) end = triMax
    }
    return end > start ? { start, count: end - start } : null
  }
  let start = buffers.positions.length
  let end = 0
  // Closing faces stand on heights of their own; a live stroke reads the ground, not them.
  const limit = buffers.fixedFrom === undefined ? buffers.positions.length : buffers.fixedFrom * 3
  for (let i = 0; i < limit; i += 3) {
    const x = buffers.positions[i] ?? 0
    const z = buffers.positions[i + 2] ?? 0
    if (bounds && (x < bounds.minX || x > bounds.maxX || z < bounds.minZ || z > bounds.maxZ)) {
      continue
    }
    buffers.positions[i + 1] = heightAt(field, x, z)
    buffers.normals.set(normalAt(field, x, z), i)
    start = Math.min(start, i)
    end = i + 3
  }
  return end > start ? { start, count: end - start } : null
}

/** Fold cut-edge vertices into the surface so each tile is one CPU mesh. */
export function buildTerrainGroundMesh(
  grid: TerrainField,
  field: TerrainField,
  holes: Ring[] = [],
  cuts: readonly GroundCutFaceSpec[] = [],
  breakGround?: TerrainBreakGround,
): TerrainMeshBuffers {
  const buffers = buildTerrainMesh(grid)
  const boundary = cutTerrainHoles(buffers, holes, { rim: cuts.length > 0 })
  if (boundary) {
    const offset = buffers.positions.length / 3
    for (const [key, name] of [
      ['positions', 'position'],
      ['normals', 'normal'],
      ['uvs', 'uv'],
    ] as const) {
      const extra = boundary.geometry.getAttribute(name).array
      const merged = new Float32Array(buffers[key].length + extra.length)
      merged.set(buffers[key])
      merged.set(extra, buffers[key].length)
      buffers[key] = merged
    }
    const extra = boundary.geometry.index?.array ?? []
    const indices = new Uint32Array(buffers.indices.length + extra.length)
    indices.set(buffers.indices)
    for (let i = 0; i < extra.length; i++) {
      indices[buffers.indices.length + i] = offset + (extra[i] ?? 0)
    }
    buffers.indices = indices
    boundary.geometry.dispose()
  }
  const split = splitTerrainBreaks(buffers, field, breakGround)
  if (split === buffers) updateTerrainGroundMesh(buffers, field)
  const faces = boundary && cuts.length ? rampCutFaces(boundary, cuts, field) : null
  return faces ? withFaces(split, faces) : split
}

/** The cut faces after the ground's own vertices, which a live stroke leaves alone. */
function withFaces(
  ground: TerrainMeshBuffers,
  faces: ReturnType<typeof rampCutFaces> & object,
): TerrainMeshBuffers {
  const offset = ground.positions.length / 3
  const join = <T extends Float32Array>(a: T, b: Float32Array) => {
    const joined = new Float32Array(a.length + b.length)
    joined.set(a)
    joined.set(b, a.length)
    return joined
  }
  const indices = new Uint32Array(ground.indices.length + faces.indices.length)
  indices.set(ground.indices)
  for (let i = 0; i < faces.indices.length; i++)
    indices[ground.indices.length + i] = offset + (faces.indices[i] ?? 0)
  return {
    ...ground,
    positions: join(ground.positions, faces.positions),
    normals: join(ground.normals, faces.normals),
    uvs: join(ground.uvs, faces.uvs),
    indices,
    fixedFrom: offset,
  }
}
