'use client'

import type { SiteWater as SiteWaterConfig, TerrainField } from '@pascal-app/core'
import {
  horizonAerialFade,
  paneTintNode,
  type SceneAtmosphereSource,
  useImmersiveXRPresentation,
  useSceneAtmosphere,
  useViewer,
  windowGainNode,
} from '@pascal-app/viewer'
import { useEffect, useMemo } from 'react'
import {
  ClampToEdgeWrapping,
  DataTexture,
  DoubleSide,
  LinearFilter,
  RedFormat,
  Shape,
  ShapeGeometry,
  UnsignedByteType,
} from 'three'
import {
  attribute,
  cameraPosition,
  color,
  float,
  mix,
  output,
  positionWorld,
  texture,
  vec2,
  vec4,
} from 'three/tsl'
import { MeshLambertNodeMaterial, MeshPhysicalNodeMaterial } from 'three/webgpu'
import { buildOceanGeometry } from './coastal-depth'
import { applyWaterOptics, waterUnderside } from './coastal-water'
import { noopRaycast } from './ground-veil'
import { resolveWaterShore } from './terrain-surround'

const FLAT_ON_THE_GROUND: [number, number, number] = [-Math.PI / 2, 0, 0]
function shapeFromWorldPoints(points: ReadonlyArray<readonly [number, number]>): ShapeGeometry {
  const shape = new Shape()
  shape.moveTo(points[0]![0], -points[0]![1])
  for (let i = 1; i < points.length; i++) shape.lineTo(points[i]![0], -points[i]![1])
  shape.closePath()
  return new ShapeGeometry(shape)
}

export function SiteWater({
  water,
  field,
  polygon,
  fadeBounds,
  daylight,
  solid,
  fogRadiance,
}: {
  water: SiteWaterConfig
  field?: TerrainField | null
  polygon?: ReadonlyArray<readonly [number, number]> | null
  fadeBounds?: { cx: number; cz: number; radius: number } | null
  daylight: boolean
  solid: boolean
  fogRadiance?: SceneAtmosphereSource['fogRadiance'] | null
}) {
  const atmosphere = useSceneAtmosphere()
  // Worn on the head, the site is its lot alone, with no ground round it.
  const bedDrawn = !useImmersiveXRPresentation()
  const detail = useViewer((s) => s.renderQuality === 'high' || s.renderQuality === 'ultra')
  const shore = useMemo(
    () => resolveWaterShore(field ?? null, polygon, water),
    [field, polygon, water],
  )
  const isHorizon =
    shore.mode === 'coast' ||
    shore.mode === 'peninsula' ||
    shore.mode === 'bay' ||
    shore.mode === 'river' ||
    shore.mode === 'island'

  const geometry = useMemo(
    () => buildSiteWaterGeometry(shore, water, field, polygon, daylight, solid, fadeBounds),
    [shore, water, field, polygon, daylight, solid, fadeBounds],
  )

  useEffect(() => () => geometry.dispose(), [geometry])

  // Suppress water deep underneath elevated hills/cliffs inside the sculpted lot so a basement
  // hole or hillside ground window never reveals subterranean ocean beneath solid rock. A 1-cell
  // dilation around every cell within +2.5 m of water level keeps the water tucked cleanly into
  // cliff feet and riverbanks with zero shoreline seams, while outside the terrain grid the water
  // extends unobstructed to the horizon.
  const terrainWaterMask = useMemo(() => {
    if (!field || shore.mode === 'polygon' || shore.mode === 'lot') return null
    const { cols, rows, spacing, origin, heights } = field
    if (cols < 2 || rows < 2 || heights.length < cols * rows) return null
    const threshold = Math.round((water.levelM + 2.5) / field.step)
    const wet = new Uint8Array(cols * rows)
    for (let i = 0; i < cols * rows; i++) {
      if (heights[i]! <= threshold) wet[i] = 1
    }
    const dilated = new Uint8Array(cols * rows)
    for (let r = 0; r < rows; r++) {
      const r0 = Math.max(0, r - 1)
      const r1 = Math.min(rows - 1, r + 1)
      for (let c = 0; c < cols; c++) {
        const c0 = Math.max(0, c - 1)
        const c1 = Math.min(cols - 1, c + 1)
        let allowed = 0
        for (let rr = r0; rr <= r1 && !allowed; rr++) {
          for (let cc = c0; cc <= c1; cc++) {
            if (wet[rr * cols + cc]) {
              allowed = 255
              break
            }
          }
        }
        dilated[r * cols + c] = allowed
      }
    }
    const tex = new DataTexture(dilated, cols, rows, RedFormat, UnsignedByteType)
    tex.minFilter = LinearFilter
    tex.magFilter = LinearFilter
    tex.wrapS = ClampToEdgeWrapping
    tex.wrapT = ClampToEdgeWrapping
    tex.generateMipmaps = false
    tex.needsUpdate = true
    return {
      texture: tex,
      originX: origin[0] - 0.5 * spacing,
      originZ: origin[1] - 0.5 * spacing,
      spanX: cols * spacing,
      spanZ: rows * spacing,
    }
  }, [field, shore.mode, water.levelM])

  useEffect(() => () => terrainWaterMask?.texture.dispose(), [terrainWaterMask])

  const material = useMemo(() => {
    const opacity = water.opacity ?? 0.94
    const options = { transparent: opacity < 1, opacity, side: DoubleSide }
    const mat = solid
      ? new MeshLambertNodeMaterial(options)
      : new MeshPhysicalNodeMaterial({ ...options, roughness: 0.19, envMapIntensity: 0 })
    mat.userData.noRooms = true
    if (mat instanceof MeshPhysicalNodeMaterial) {
      const depth = geometry.hasAttribute('waterDepth')
        ? attribute('waterDepth', 'float')
        : float(1.15)
      applyWaterOptics(mat, {
        water,
        shore,
        depth,
        breakerDepth: geometry.hasAttribute('breakerDepth')
          ? attribute('breakerDepth', 'float')
          : null, // Bounded surfaces have no bathymetry to drive surf or caustics.
        bedDrawn,
        atmosphere,
        detail,
        horizon: isHorizon && daylight,
        fogRadiance: fogRadiance ?? atmosphere?.fogRadiance,
      })
    } else {
      mat.colorNode = color(water.color ?? '#24667d')
      if (isHorizon && daylight && fogRadiance) {
        const ray = positionWorld.sub(cameraPosition)
        mat.fog = false
        mat.outputNode = vec4(
          mix(
            output.rgb,
            fogRadiance(ray.normalize()).mul(paneTintNode()),
            horizonAerialFade(ray, { from: 460, to: 2650 }),
          ).mul(windowGainNode()),
          output.a,
        )
      }
    }

    const { shown } = waterUnderside()
    mat.maskNode = shown
    if (terrainWaterMask) {
      const uv = positionWorld.xz
        .sub(vec2(terrainWaterMask.originX, terrainWaterMask.originZ))
        .div(vec2(terrainWaterMask.spanX, terrainWaterMask.spanZ))
      const inField = uv.x
        .greaterThanEqual(0)
        .and(uv.x.lessThanEqual(1))
        .and(uv.y.greaterThanEqual(0))
        .and(uv.y.lessThanEqual(1))
      const allowed = texture(terrainWaterMask.texture, uv).r
      mat.maskNode = shown.and(inField.not().or(allowed.greaterThan(0.25)))
    }

    return mat
  }, [
    water,
    geometry,
    shore,
    atmosphere,
    bedDrawn,
    detail,
    isHorizon,
    daylight,
    solid,
    fogRadiance,
    terrainWaterMask,
  ])

  useEffect(() => () => material.dispose(), [material])

  return (
    <mesh
      geometry={geometry}
      material={material}
      name="site-water"
      position={[0, water.levelM, 0]}
      raycast={noopRaycast}
      receiveShadow
      rotation={FLAT_ON_THE_GROUND}
      userData={{ pascalExport: 'strip' }}
    />
  )
}

export function buildSiteWaterGeometry(
  shore: ReturnType<typeof resolveWaterShore>,
  water: SiteWaterConfig,
  field: TerrainField | null | undefined,
  polygon: ReadonlyArray<readonly [number, number]> | null | undefined,
  daylight: boolean,
  solid: boolean,
  fadeBounds?: { cx: number; cz: number; radius: number } | null,
) {
  if (shore.mode === 'polygon' && water.polygon && water.polygon.length >= 3) {
    return shapeFromWorldPoints(water.polygon)
  }
  if (shore.mode === 'lot' && polygon && polygon.length >= 3) {
    return shapeFromWorldPoints(polygon)
  }

  const ox = shore.dirX
  const oz = shore.dirZ
  const px = -oz
  const pz = ox
  const baseC = shore.shoreCoord - (shore.cx * ox + shore.cz * oz)
  const originX = shore.cx + ox * baseC
  const originZ = shore.cz + oz * baseC
  const pt = (along: number, side: number): [number, number] => [
    originX + ox * along + px * side,
    originZ + oz * along + pz * side,
  ]

  if (shore.mode === 'lake') {
    const back = -Math.max(shore.lotRadius * 1.15, 60)
    const front = shore.reachM + 200
    const halfW = shore.lakeHalfWidthM + 200
    return shapeFromWorldPoints([
      pt(back, -halfW),
      pt(front, -halfW),
      pt(front, halfW),
      pt(back, halfW),
    ])
  }

  if (shore.mode === 'river') {
    // Wide corridor stretching horizon-to-horizon along the river axis, tucked cleanly under
    // both riverbanks so every meander fills without showing straight water edges.
    const span = daylight ? 5500 : Math.max((fadeBounds?.radius ?? 60) * 10, 800)
    const back = -Math.max(shore.lotRadius * 0.9, 130)
    const front = shore.riverWidthM + Math.max(shore.lotRadius * 0.9, 160)
    return shapeFromWorldPoints([
      pt(back, -span),
      pt(front, -span),
      pt(front, span),
      pt(back, span),
    ])
  }

  if (shore.mode === 'coast' || shore.mode === 'bay') {
    const radius = daylight ? 6000 : Math.max((fadeBounds?.radius ?? 60) * 10, 600)
    const back = -Math.max(shore.lotRadius * 1.25, 140)
    const pts: [number, number][] = []
    pts.push(pt(back, -radius))
    const segments = 48
    for (let i = 0; i <= segments; i++) {
      const theta = -Math.PI / 2 + (i / segments) * Math.PI
      pts.push(pt(Math.cos(theta) * radius, Math.sin(theta) * radius))
    }
    pts.push(pt(back, radius))
    return !solid && polygon && polygon.length >= 3
      ? buildOceanGeometry(pts, polygon, field ?? null, shore, water)
      : shapeFromWorldPoints(pts)
  }

  if (shore.mode === 'peninsula') {
    // Wide 270° ocean disc wrapping around front, left, and right of the promontory while
    // leaving the mainland hills cleanly above water behind (-along).
    const radius = daylight ? 6000 : Math.max((fadeBounds?.radius ?? 60) * 10, 600)
    const back = -Math.max(shore.lotRadius * 3.5, 520)
    const pts: [number, number][] = []
    pts.push(pt(back, -radius))
    const segments = 56
    for (let i = 0; i <= segments; i++) {
      const theta = -Math.PI * 0.68 + (i / segments) * (Math.PI * 1.36)
      pts.push(pt(Math.cos(theta) * radius, Math.sin(theta) * radius))
    }
    pts.push(pt(back, radius))
    return shapeFromWorldPoints(pts)
  }

  // Island / legacy horizon: 360° sea disc centered on the site.
  const radius = daylight ? 6000 : Math.max((fadeBounds?.radius ?? 60) * 8, 500)
  const cx = fadeBounds?.cx ?? shore.cx
  const cz = fadeBounds?.cz ?? shore.cz
  const segments = 64
  const pts: [number, number][] = []
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2
    pts.push([cx + Math.cos(a) * radius, cz + Math.sin(a) * radius])
  }
  return !solid && polygon && polygon.length >= 3
    ? buildOceanGeometry(pts, polygon, field ?? null, shore, water)
    : shapeFromWorldPoints(pts)
}
