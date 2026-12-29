import type { SceneMaterial, SceneMaterialId, SiteNode } from '@pascal-app/core'
import {
  createDaylightGroundMaterial,
  resolveMaterialRef,
  UNDERGROUND_RIM,
} from '@pascal-app/viewer'
import { useFrame } from '@react-three/fiber'
import { useEffect, useMemo, useState } from 'react'
import type { Material } from 'three'
import {
  MeshLambertNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
} from 'three/webgpu'
import { groundHoleColorNode, groundHoleShadowNode, setSolidGroundMask } from './ground-hole'
import { applyTerrainFinish } from './terrain-finish'
import type { DecodedSiteTerrainGenOverlay } from './terrain-gen-overlay'
import type { TerrainGenOverlay } from './terrain-overlay-textures'
import { applyTerrainSlopeRock, resolveRockColorHex } from './terrain-slope-material'
import { applyTerrainAntiTiling, hasTileableTerrainMaps } from './terrain-tiling'
import { buildTerrainZoneSplat, type TerrainZoneSplat } from './terrain-zone-splat'
import type { TiledSite } from './use-tiled-site'

/** Everything the tiled ground's surface is made from, but the light it stands in. */
export type TiledGroundFinish = {
  site: SiteNode
  /** The material painted on the ground, shared: a build works on its own copy. */
  painted: Material | null
  /** Changes when a library material's textures arrive, so the copy is made again. */
  paintedVersion: number | undefined
  rockColor: string | undefined
  zones: TerrainZoneSplat | null
  overlay: TerrainGenOverlay | null
  sculpted: boolean
}

const DEFAULT_ROCK = '#ae9473'

export function useTiledGroundFinish(
  site: SiteNode,
  tiled: TiledSite | null,
  overlay: DecodedSiteTerrainGenOverlay | null,
  solid: boolean,
  sceneMaterials: Record<SceneMaterialId, SceneMaterial>,
): TiledGroundFinish | null {
  const groundRef = tiled ? site.slots?.ground : undefined
  const rockRef = tiled ? site.slots?.rock : undefined
  const painted = useMemo(
    () => resolveMaterialRef(groundRef, sceneMaterials, solid ? 'solid' : 'rendered'),
    [groundRef, sceneMaterials, solid],
  )
  const [paintedVersion, setPaintedVersion] = useState(painted?.version)
  useFrame(() => {
    if (painted?.version !== paintedVersion) setPaintedVersion(painted?.version)
  })
  const rockColor = useMemo(() => {
    if (!rockRef) return undefined
    const rock = resolveMaterialRef(rockRef, sceneMaterials, 'rendered') as {
      color?: { getHexString?: () => string }
    } | null
    const hex = rock?.color?.getHexString?.()
    return resolveRockColorHex(rockRef, sceneMaterials, hex && `#${hex}`)
  }, [rockRef, sceneMaterials])
  const authoredZones = tiled ? site.terrainZones : undefined
  const zones = useMemo(() => buildTerrainZoneSplat(authoredZones), [authoredZones])
  useEffect(() => () => zones?.texture.dispose(), [zones])
  const sculpted = Boolean(tiled?.field)
  const generated = overlay?.handle.overlay ?? null
  return useMemo(
    () =>
      tiled
        ? { site, painted, paintedVersion, rockColor, zones, overlay: generated, sculpted }
        : null,
    [Boolean(tiled), site, painted, paintedVersion, rockColor, zones, generated, sculpted],
  )
}

/** The tiled ground's own material: paint or soil, then rock on its slopes, shores and zones. */
export function buildTiledGroundMaterial(
  { site, painted, rockColor, zones, overlay, sculpted }: TiledGroundFinish,
  {
    bgColor,
    daylight,
    solid,
    hasBasement,
    impliedBelow,
  }: {
    bgColor: string
    daylight: boolean
    solid: boolean
    hasBasement: boolean
    impliedBelow: boolean
  },
): MeshLambertNodeMaterial | MeshStandardNodeMaterial {
  const { water, terrainZones, environment } = site
  const procedural =
    !solid && Boolean(sculpted || water || terrainZones?.length || environment || overlay)
  const material =
    procedural && painted instanceof MeshStandardNodeMaterial
      ? new MeshPhysicalNodeMaterial().copy(painted)
      : painted
        ? (painted.clone() as MeshLambertNodeMaterial | MeshStandardNodeMaterial)
        : procedural
          ? new MeshPhysicalNodeMaterial({ color: bgColor, roughness: 0.94 })
          : daylight
            ? createDaylightGroundMaterial(solid, { color: bgColor })
            : new MeshLambertNodeMaterial({ color: bgColor })
  if (painted || procedural) material.userData.noRooms = true
  material.polygonOffset = true
  material.polygonOffsetFactor = 1
  material.polygonOffsetUnits = 1
  setSolidGroundMask(material, hasBasement, impliedBelow)
  if (procedural && material instanceof MeshPhysicalNodeMaterial) {
    applyTerrainFinish(material, site, rockColor ?? DEFAULT_ROCK)
  } else if (
    !solid &&
    material instanceof MeshStandardNodeMaterial &&
    hasTileableTerrainMaps(material)
  ) {
    applyTerrainAntiTiling(material)
  }
  if (hasBasement) {
    if (!(material as { map?: unknown }).map)
      material.colorNode = groundHoleColorNode(UNDERGROUND_RIM, material.colorNode ?? undefined)
    material.receivedShadowNode = groundHoleShadowNode()
  }
  const biome = environment?.biome
  const tintBaseWithBiome = Boolean(biome && biome !== 'default')
  if (sculpted || tintBaseWithBiome || water || zones || overlay)
    applyTerrainSlopeRock(material, {
      solid,
      rockColor,
      biome,
      tintBaseWithBiome,
      waterLevelM: water?.levelM,
      shoreStyle: water?.shoreStyle,
      zoneSplat: zones,
      terrainGenOverlay: overlay,
    })
  return material
}
