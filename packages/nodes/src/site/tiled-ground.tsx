'use client'

import {
  heightAt,
  type Ring,
  type SiteNode,
  surfaceHeightAt,
  type TerrainBreakNode,
  type TerrainField,
  tileFieldOf,
} from '@pascal-app/core'
import { useEffect, useMemo } from 'react'
import type { BufferGeometry, Material } from 'three'
import { buildTerrainTileIndex } from '../terrain-tile/clusters'
import { lotMaskedMaterial } from './lot-mask'
import type { GroundCutFaceSpec } from './ramp-cut-faces'
import { buildTerrainMaskInstances, type DecodedSiteTerrainGenOverlay } from './terrain-gen-overlay'
import type { TerrainGroundPresentation } from './terrain-ground-mesh'
import { TerrainGroundRenderer } from './terrain-ground-renderer'
import { ClusteredTerrainTiles } from './terrain-ground-surface'
import { buildTerrainRoads } from './terrain-roads'
import type { TiledSite } from './use-tiled-site'

/** Below the over-floor cut's own floor: the plate's edge stands there, and closes the soil. */
const FLOOR_EDGE_M = 0.15

type Polygon = SiteNode['polygon']['points']
export type TiledGround = {
  site: SiteNode
  presentation: TerrainGroundPresentation
  roads: ReturnType<typeof buildTerrainRoads> | null
}

/** The lowest the ground stands anywhere on the site: what a tile can cast a shadow down to. */
function lowestGround(tiled: TiledSite, field: TerrainField): number | undefined {
  let min = field.contextHeight ?? Number.POSITIVE_INFINITY
  const grids = [field, ...tiled.tiles.map(tileFieldOf)]
  for (const grid of grids) {
    if (!grid) continue
    for (const sample of grid.heights) min = Math.min(min, sample * grid.step)
  }
  const side = (height: TerrainBreakNode['left']) => {
    for (const value of Array.isArray(height) ? height : [height])
      if (typeof value === 'number') min = Math.min(min, value)
  }
  for (const edge of field.terrainBreaks ?? []) {
    side(edge.left)
    side(edge.right)
  }
  return Number.isFinite(min) ? min : undefined
}

/** What the tiled ground of a site is drawn from; `null` where the site has no such ground. */
export function useTiledGround({
  site,
  tiled,
  field,
  material,
  veil,
  holes,
  overFloorsOpen,
  polygon,
  visible,
  grounded,
  apron,
}: {
  site: SiteNode
  tiled: TiledSite | null
  field: TerrainField | null
  material: Material
  veil: Material
  holes: Ring[]
  /** Whether the ground is cut over the storeys it stands over (see `holes` in `SiteRenderer`). */
  overFloorsOpen: boolean
  polygon: Polygon | undefined
  visible: boolean
  /** False on a replaced ground, which carries on past the lot. */
  grounded: boolean
  apron: BufferGeometry | null
}): TiledGround | null {
  const shown = tiled && field && polygon ? { tiled, field, polygon } : null
  const lot = shown?.polygon
  const lotMaterials = useMemo(
    () =>
      lot
        ? { surface: lotMaskedMaterial(material, lot), veil: lotMaskedMaterial(veil, lot) }
        : null,
    [lot, material, veil],
  )
  useEffect(
    () => () => {
      lotMaterials?.surface.dispose()
      lotMaterials?.veil.dispose()
    },
    [lotMaterials],
  )

  const cuts = useMemo<readonly GroundCutFaceSpec[]>(() => {
    if (!tiled) return []
    if (!overFloorsOpen || tiled.overFloorCuts.length === 0) return tiled.rampCuts
    return [
      ...tiled.rampCuts,
      ...tiled.overFloorCuts.map((cut) => ({
        ring: cut.ring,
        structureAt: (x: number, z: number) =>
          cut.meetsRoof?.(x, z) ? null : { top: cut.floorY, bottom: cut.floorY - FLOOR_EDGE_M },
      })),
    ]
  }, [tiled, overFloorsOpen])

  const network = tiled ? site.terrainRoads : undefined
  const waterLevelM = site.water?.levelM
  const roads = useMemo(() => {
    if (!network?.roads.length) return null
    return buildTerrainRoads(
      network,
      (x, z) => (field ? surfaceHeightAt(field, x, z) : 0),
      undefined,
      {
        surroundingBuildings: site.surroundingBuildings,
        lotPolygon: polygon,
        apron,
        survey: site.terrainGenOverlay,
        waterLevelM,
        castShadow: false,
        receiveShadow: true,
      },
    )
  }, [
    network,
    field,
    site.surroundingBuildings,
    site.terrainGenOverlay,
    polygon,
    apron,
    waterLevelM,
  ])
  useEffect(() => () => roads?.dispose(), [roads])

  const tileIndex = useMemo(() => buildTerrainTileIndex(tiled?.tiles ?? []), [tiled?.tiles])
  const minTerrainY = useMemo(
    () => (tiled && field ? lowestGround(tiled, field) : undefined),
    [tiled, field],
  )

  return useMemo(() => {
    if (!(tiled && field && polygon && lotMaterials)) return null
    return {
      site,
      roads,
      presentation: {
        siteId: site.id,
        field,
        material,
        veil,
        lotMaterial: lotMaterials.surface,
        lotVeil: lotMaterials.veil,
        holes,
        cuts,
        polygon,
        visible,
        showSkirt: grounded && !apron,
        tiles: tiled.tiles,
        tileIndex,
        clusteredTiles: true,
        minTerrainY,
        water: site.water,
      },
    }
  }, [
    tiled,
    site,
    field,
    polygon,
    lotMaterials,
    roads,
    material,
    veil,
    holes,
    cuts,
    visible,
    grounded,
    apron,
    tileIndex,
    minTerrainY,
  ])
}

/** The tiled ground itself, inside the `TerrainGroundContext` its presentation is given to. */
export function TiledGroundSurfaces({
  ground: { site, presentation, roads },
  overlay,
}: {
  ground: TiledGround
  overlay: DecodedSiteTerrainGenOverlay | null
}) {
  return (
    <>
      {presentation.tiles.length > 0 && <ClusteredTerrainTiles />}
      {presentation.visible && (
        <>
          <TerrainGroundRenderer site={site} tiles={presentation.tiles} />
          {overlay && <GroundTufts field={presentation.field} overlay={overlay} site={site} />}
          {roads && <primitive object={roads.group} />}
        </>
      )}
    </>
  )
}

/** The undergrowth a generated ground asks for, in one instanced draw. */
function GroundTufts({
  site,
  field,
  overlay,
}: {
  site: SiteNode
  field: TerrainField
  overlay: DecodedSiteTerrainGenOverlay
}) {
  const spec = site.terrainGenOverlay
  const waterLevelM = site.water?.levelM
  const tufts = useMemo(() => {
    const { biomeSplatBytes, width, height } = overlay
    if (!spec || !biomeSplatBytes) return null
    return buildTerrainMaskInstances(
      biomeSplatBytes,
      width,
      height,
      spec.originX,
      spec.originZ,
      spec.spanX,
      spec.spanZ,
      (x, z) => heightAt(field, x, z),
      { waterLevelM, grassColorHex: '#5b7a3f', scrubColorHex: '#435d2d' },
    )
  }, [spec, overlay, field, waterLevelM])
  useEffect(() => () => tufts?.dispose(), [tufts])
  return tufts ? <primitive object={tufts.group} /> : null
}
