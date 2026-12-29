'use client'

import { type SiteNode, type TerrainField, useSceneNodeSelector } from '@pascal-app/core'
import {
  horizonAerialFade,
  paneTintNode,
  type SceneAtmosphereSource,
  SITE_GROUND,
  SITE_HORIZON,
  windowGainNode,
} from '@pascal-app/viewer'
import { useEffect, useMemo } from 'react'
import type { BufferGeometry, Material } from 'three'
import { cameraPosition, mix, output, positionWorld, vec4 } from 'three/tsl'
import type { MeshLambertNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { useShallow } from 'zustand/react/shallow'
import { CoastalWater } from './coastal-water'
import { noopRaycast } from './ground-veil'
import type { RoadCorridor } from './road-corridor'
import { hasLandscape } from './shore-ground'
import { SiteWater } from './site-water'
import { buildSchematicSurroundings, buildSurroundingMassing } from './surrounding-massing'
import {
  buildTerrainSurroundGeometry,
  resolveTerrainFocus,
  resolveWaterShore,
} from './terrain-surround'

type Polygon = SiteNode['polygon']['points']
type Haze = SceneAtmosphereSource['fogRadiance']

export type SurroundApron = { geometry: BufferGeometry; material: Material }

/**
 * The land round the lot, from its property line out to the horizon, for a site that says what
 * lies there (`hasLandscape`) or whose lot has a relief of its own: it stands in for the flat horizon disc. `null` for every other site
 * and while `shown` is false. It wears the lot's own ground, faded into `haze` far away.
 */
export function useSurroundApron({
  site,
  polygon,
  field,
  relief,
  shown,
  ground,
  haze,
}: {
  site: SiteNode
  polygon: Polygon | undefined
  field: TerrainField | null
  /** The lot's own ground stands off the datum, so the land goes on from its edge. */
  relief: boolean
  shown: boolean
  ground: MeshLambertNodeMaterial | MeshStandardNodeMaterial
  haze: Haze | null
}): SurroundApron | null {
  const { water, environment } = site
  const wanted = shown && (relief || hasLandscape(site))
  const geometry = useMemo(
    () => (wanted ? buildTerrainSurroundGeometry(field, polygon, water, environment) : null),
    [wanted, field, polygon, water, environment],
  )
  useEffect(() => () => geometry?.dispose(), [geometry])

  const material = useMemo(() => {
    if (!wanted) return null
    const apron = ground.clone() as typeof ground
    if (haze) {
      const ray = positionWorld.sub(cameraPosition)
      const fade = horizonAerialFade(ray, { from: 460, to: 2650 })
      const far = haze(ray.normalize()).mul(paneTintNode())
      apron.fog = false
      apron.outputNode = vec4(mix(output.rgb, far, fade).mul(windowGainNode()), output.a)
    }
    apron.polygonOffset = true
    apron.polygonOffsetFactor = 2
    apron.polygonOffsetUnits = 2
    return apron
  }, [wanted, ground, haze])
  useEffect(() => () => material?.dispose(), [material])

  return useMemo(() => (geometry && material ? { geometry, material } : null), [geometry, material])
}

/**
 * What the site draws round and over its lot: the land, the sea or a lake, its other waters, and
 * the buildings around. A site with none of it mounts nothing here. The water sheets stay direct
 * children of the site's own group, where the viewer looks for the sea an eye can dive into.
 */
export function SiteLandscape({
  site,
  polygon,
  field,
  apron,
  fadeBounds,
  daylight,
  solid,
  haze,
  mainWater,
  roads,
}: {
  site: SiteNode
  polygon: Polygon
  field: TerrainField | null
  apron: SurroundApron | null
  fadeBounds: { cx: number; cz: number; radius: number } | null
  daylight: boolean
  solid: boolean
  haze: Haze | undefined
  /** Whether `site.water` is drawn: not over a level wholly below grade, nor on a replaced ground. */
  mainWater: boolean
  /** The streets round the lot, which the distant city leaves clear. */
  roads?: readonly RoadCorridor[]
}) {
  const water = mainWater ? site.water : undefined
  const sheet = { daylight, fadeBounds, field, fogRadiance: haze, polygon, solid }
  // The open coast has a measured bed; a clipped, moved or see-through sheet keeps its outline.
  const openCoast =
    water?.extent === 'coast' && water.opacity === undefined && water.shoreOffsetM === undefined
  const buildings = site.surroundingBuildings?.length ? site.surroundingBuildings : null
  return (
    <>
      {apron && (
        <mesh
          geometry={apron.geometry}
          material={apron.material}
          name="horizon"
          raycast={noopRaycast}
          receiveShadow
          userData={{ pascalExport: 'strip', [SITE_GROUND]: 'solid', [SITE_HORIZON]: true }}
        />
      )}
      {water &&
        (openCoast ? (
          <CoastalWater
            field={field}
            polygon={polygon}
            solid={solid}
            surround={apron?.geometry ?? null}
            water={water}
          />
        ) : (
          <SiteWater {...sheet} water={water} />
        ))}
      {site.waters?.map((body) => (
        <SiteWater key={body.id} {...sheet} water={body} />
      ))}
      {buildings && <ContextBuildings buildings={buildings} solid={solid} />}
      {buildings && apron && (
        <DistantCity field={field} polygon={polygon} roads={roads} site={site} />
      )}
    </>
  )
}

type Buildings = NonNullable<SiteNode['surroundingBuildings']>

/** The buildings round the lot, as massing in at most two draws. */
function ContextBuildings({ buildings, solid }: { buildings: Buildings; solid: boolean }) {
  const massing = useMemo(
    () =>
      buildSurroundingMassing(buildings, {
        castShadow: true,
        receiveShadow: true,
        foundationSkirtM: 0.8,
        solid,
      }),
    [buildings, solid],
  )
  useEffect(() => () => massing.dispose(), [massing])
  return <primitive object={massing.group} />
}

/** The city past them, out to the haze: one mesh of schematic blocks on the land round the lot. */
function DistantCity({
  site,
  polygon,
  field,
  roads,
}: {
  site: SiteNode
  polygon: Polygon
  field: TerrainField | null
  roads?: readonly RoadCorridor[]
}) {
  const { surroundingBuildings: buildings, water, environment } = site
  const shore = useMemo(() => resolveWaterShore(field, polygon, water), [field, polygon, water])
  const focusCenter = useSceneNodeSelector(
    useShallow((nodes) => resolveTerrainFocus(nodes, site, shore)),
  )
  const mesh = useMemo(
    () =>
      buildSchematicSurroundings(shore, buildings ?? [], water, environment, {
        focusCenter,
        roadCorridors: roads,
      }),
    [buildings, shore, water, environment, focusCenter, roads],
  )
  useEffect(
    () => () => {
      mesh?.geometry.dispose()
      mesh?.material.dispose()
    },
    [mesh],
  )
  return mesh ? <primitive object={mesh} /> : null
}
