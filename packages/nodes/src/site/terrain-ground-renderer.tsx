'use client'

import {
  type SiteNode,
  TERRAIN_CONTINUATION_DISTANCE,
  TERRAIN_TILE_SIZE,
  type TerrainTileNode,
  terrainBaseIdentityOf,
  terrainPreviewField,
  useDrawnTerrain,
} from '@pascal-app/core'
import { SITE_GROUND } from '@pascal-app/viewer'
import { useEffect, useMemo, useRef } from 'react'
import type { BufferAttribute } from 'three'
import { breakGeometryKey, identityKey } from '../terrain-tile/mesh-inputs'
import { GroundVeil } from './ground-veil'
import { buildTerrainSkirt, skirtRing, updateTerrainSkirt } from './terrain-geometry'
import {
  buildTerrainGroundMesh,
  parseContinuationPatchCoords,
  type TerrainGroundBounds,
  type TerrainGroundPatch,
  terrainGroundPatches,
} from './terrain-ground'
import {
  type TerrainGroundPresentation,
  TerrainGroundSurface,
  useTerrainGround,
} from './terrain-ground-mesh'
import { terrainBufferGeometry } from './terrain-tile-cluster-set'

// Include +1 tile beyond the 64 m continuation radius so half-metre edge normals stay exact.
const CONTINUATION_DEPENDENCY_RADIUS =
  Math.ceil(TERRAIN_CONTINUATION_DISTANCE / TERRAIN_TILE_SIZE) + 1

function TerrainGroundPatchSurface({
  patch,
  siteTerrain,
  tiles,
  ground,
}: {
  patch: TerrainGroundPatch
  siteTerrain: SiteNode['terrain']
  tiles: readonly TerrainTileNode[]
  ground: TerrainGroundPresentation
}) {
  const patchRef = useRef(patch)
  patchRef.current = patch
  const fieldRef = useRef(ground.field)
  fieldRef.current = ground.field
  const coords = parseContinuationPatchCoords(patch.key)
  const inputsKey = coords
    ? `${identityKey([
        ...tiles.filter(
          (tile) =>
            Math.abs(tile.ix - coords[0]) <= CONTINUATION_DEPENDENCY_RADIUS &&
            Math.abs(tile.iz - coords[1]) <= CONTINUATION_DEPENDENCY_RADIUS,
        ),
        terrainBaseIdentityOf(ground.field),
        ground.field.readStoredHeightAt ? ground.field : undefined,
      ])}|${breakGeometryKey(ground.field)}`
    : identityKey([patch, ground.field])
  // biome-ignore lint/correctness/useExhaustiveDependencies: continuation patches depend strictly on contributing local tiles, breaks, cuts, and site base terrain.
  const buffers = useMemo(
    () =>
      buildTerrainGroundMesh(
        patchRef.current.grid,
        fieldRef.current,
        [...ground.holes, ...patchRef.current.holes],
        ground.cuts,
      ),
    [
      patch.key,
      siteTerrain,
      ground.field.spacing,
      ground.field.contextHeight,
      inputsKey,
      ground.holes,
      ground.cuts,
    ],
  )
  return <TerrainGroundSurface buffers={buffers} />
}

export function TerrainGroundRenderer({
  site,
  tiles,
}: {
  site: SiteNode
  tiles: readonly TerrainTileNode[]
}) {
  const ground = useTerrainGround()
  const patches = useMemo(
    () => terrainGroundPatches(site, tiles),
    [site.terrain, site.polygon, tiles],
  )
  return (
    <>
      {ground &&
        patches.map((patch) => (
          <TerrainGroundPatchSurface
            ground={ground}
            key={patch.key}
            patch={patch}
            siteTerrain={site.terrain}
            tiles={tiles}
          />
        ))}
      {ground?.showSkirt && <TerrainGroundSkirt />}
    </>
  )
}

function TerrainGroundSkirt() {
  const ground = useTerrainGround()
  const target = useMemo(() => {
    if (!ground) return null
    const buffers = buildTerrainSkirt(ground.field, skirtRing(ground.field, ground.polygon))
    const geometry = terrainBufferGeometry({
      ...buffers,
      uvs: new Float32Array((buffers.positions.length / 3) * 2),
    })
    return { buffers, geometry }
  }, [ground?.field, ground?.polygon])
  useEffect(() => () => target?.geometry.dispose(), [target])
  useEffect(() => {
    if (!ground || !target) return
    const refresh = (bounds?: TerrainGroundBounds) => {
      const live = useDrawnTerrain.getState().fieldOf(ground.siteId)
      const field = live ? terrainPreviewField(live, ground.field) : ground.field
      const range = updateTerrainSkirt(field, target.buffers, bounds)
      if (!range) return
      // A dab moves heights only: the points it reached are uploaded, and no normal.
      const position = target.geometry.getAttribute('position') as BufferAttribute
      let start = bounds ? range.start : 0
      let end = bounds ? range.start + range.count : position.array.length
      for (const pending of position.updateRanges) {
        start = Math.min(start, pending.start)
        end = Math.max(end, pending.start + pending.count)
      }
      position.clearUpdateRanges()
      position.addUpdateRange(start, end - start)
      position.needsUpdate = true
      if (!bounds) (target.geometry.getAttribute('normal') as BufferAttribute).needsUpdate = true
      target.geometry.computeBoundingSphere()
    }
    refresh()
    let previous = useDrawnTerrain.getState().fieldOf(ground.siteId)
    return useDrawnTerrain.subscribe((state) => {
      const field = state.fieldOf(ground.siteId)
      if (field === previous) return
      previous = field
      const stroke = state.strokes.get(ground.siteId) ?? state.remoteStrokes.get(ground.siteId)
      const patch = stroke?.lastPatch
      if (!field || !patch) {
        refresh()
        return
      }
      const halo = ground.field.spacing
      refresh({
        minX: field.origin[0] + patch.col0 * field.spacing - halo,
        minZ: field.origin[1] + patch.row0 * field.spacing - halo,
        maxX: field.origin[0] + (patch.col0 + patch.cols - 1) * field.spacing + halo,
        maxZ: field.origin[1] + (patch.row0 + patch.rows - 1) * field.spacing + halo,
      })
    })
  }, [ground?.siteId, ground?.field, target])
  if (!ground || !target || !ground.visible) return null
  return (
    <>
      <mesh
        geometry={target.geometry}
        material={ground.material}
        receiveShadow
        userData={{ [SITE_GROUND]: 'solid' }}
      />
      <GroundVeil geometry={target.geometry} material={ground.veil} />
    </>
  )
}
