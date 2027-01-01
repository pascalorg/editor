'use client'

import { type TerrainTileNode, terrainBaseIdentityOf, useRegistry } from '@pascal-app/core'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Group } from 'three'
import {
  type TerrainGroundPresentation,
  TerrainGroundSurface,
  useTerrainGround,
} from '../site/terrain-ground-mesh'
import { getTerrainTileIndex, indexedTileRimDependencies, terrainTileCoordKey } from './clusters'
import { buildTerrainTileRenderMeshes } from './geometry'
import { buildTerrainTileLod1Mesh } from './lod1'
import { breakGeometryKey, identityKey, tileMeetsLot } from './mesh-inputs'

function StandaloneTerrainTile({
  node,
  ground,
}: {
  node: TerrainTileNode
  ground: TerrainGroundPresentation
}) {
  const tileIndex = getTerrainTileIndex(ground.tiles, ground.tileIndex)
  const ownsPatch = tileIndex.get(terrainTileCoordKey(node.ix, node.iz))?.id === node.id
  // Skip building vertex buffers entirely for tiles wholly outside the property line.
  const drawn = useMemo(
    () => tileMeetsLot(node, ground.polygon),
    [node.ix, node.iz, ground.polygon],
  )
  // The mesh reads this tile, its eight neighbours' rim, continuation-range tiles across gaps,
  // and the breaks: the ground is rebuilt for any tile or break, and unrelated tiles do not change.
  const field = useRef(ground.field)
  field.current = ground.field
  const inputs = (() => {
    const deps = indexedTileRimDependencies(node, tileIndex, ground.field.spacing)
    const baseDep =
      deps.some((dep) => dep === undefined) || (ground.field.terrainBreaks?.length ?? 0) > 0
        ? terrainBaseIdentityOf(ground.field)
        : undefined
    return `${identityKey([
      ...deps,
      baseDep,
      ground.field.readStoredHeightAt ? ground.field : undefined,
    ])}|${ground.field.spacing}|${ground.field.contextHeight ?? ''}|${breakGeometryKey(ground.field)}`
  })()
  const [denseOverride, setDenseOverride] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset promotion state when tile inputs change.
  useEffect(() => {
    setDenseOverride(false)
  }, [inputs])
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the inputs the mesh reads (above), not on the field object.
  const meshes = useMemo(
    () =>
      drawn && field.current && ownsPatch
        ? buildTerrainTileRenderMeshes(node, field.current, ground.holes, ground.cuts, {
            forceDense: denseOverride,
            includeLod1: false,
          })
        : null,
    [drawn, node, inputs, ground.holes, ground.cuts, ownsPatch, denseOverride],
  )
  const lod1Builder = useMemo(
    () =>
      meshes?.lod1Eligible
        ? () =>
            field.current
              ? buildTerrainTileLod1Mesh(node, field.current, ground.holes, ground.cuts, {
                  forceDense: denseOverride,
                  skipEligibilityCheck: true,
                })
              : null
        : null,
    [meshes, node, ground.holes, ground.cuts, denseOverride],
  )
  if (!meshes) return null
  return (
    <TerrainGroundSurface
      buffers={meshes.lod0}
      drawn={drawn}
      lod1Buffers={meshes.lod1}
      lod1Builder={lod1Builder}
      onLiveEnd={() => setDenseOverride(false)}
      onLiveTouch={() => setDenseOverride(true)}
    />
  )
}

export default function TerrainTileRenderer({ node }: { node: TerrainTileNode }) {
  const root = useMemo(() => new Group(), [])
  const ref = useRef(root)
  useRegistry(node.id, 'terrain-tile', ref)
  const ground = useTerrainGround()
  // When `SiteRenderer` owns the clustered terrain pipeline (`ground.clusteredTiles`), tiles are
  // built incrementally inside `ClusteredTerrainTiles` and merged into <= 16 spatial chunk meshes.
  return (
    <primitive object={root} ref={ref}>
      {ground && !ground.clusteredTiles && <StandaloneTerrainTile ground={ground} node={node} />}
    </primitive>
  )
}
