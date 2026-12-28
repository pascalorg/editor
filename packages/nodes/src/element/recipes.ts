import {
  ELEMENT_RECIPES,
  type ElementContracts,
  type ParamValue,
  type ProfileSet,
} from '@pascal-app/core'
import {
  type GeometryDetail,
  geometryBounds,
  geometryHash,
  type JsonValue,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { box } from './box'
import { cutStock } from './cut-stock'
import { extrude, type PlanarSurface, type Point2, surfaceAxes } from './planar'
import { sweepProfile } from './profile'

export const ELEMENT_RECIPE_IDS = Object.keys(ELEMENT_RECIPES)
export const dimension = (params: Record<string, ParamValue>, key: string, fallback: number) => {
  const value = params[key] ?? fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw new Error(`Invalid ${key}`)
  return value
}
export function recipeSurface(
  recipeId: string,
  params: Record<string, ParamValue>,
  contracts?: ElementContracts,
): PlanarSurface {
  const declared = contracts?.hostsOpening?.[0]
  if (declared) return declared
  const width = dimension(params, 'width', 1)
  const thickness = dimension(params, 'thickness', 0.2)
  if (ELEMENT_RECIPES[recipeId]?.layers === 'top') {
    const depth = dimension(params, 'depth', 1)
    return {
      surfaceId: 'top',
      frame: { origin: [0, thickness, 0], uAxis: [1, 0, 0], normal: [0, 1, 0] },
      polygon: [
        [-width / 2, -depth / 2],
        [width / 2, -depth / 2],
        [width / 2, depth / 2],
        [-width / 2, depth / 2],
      ],
      thickness,
      cutMode: 'none',
    }
  }
  const height = dimension(params, 'height', 1)
  return {
    surfaceId: 'front',
    frame: { origin: [0, 0, thickness / 2], uAxis: [1, 0, 0], normal: [0, 0, 1] },
    polygon: [
      [-width / 2, 0],
      [width / 2, 0],
      [width / 2, height],
      [-width / 2, height],
    ],
    thickness,
    cutMode: 'none',
  }
}

/** Fragment shapes use only the dimensions they read in their shape hash. */
export function buildElementRecipe(
  recipeId: string,
  version: number,
  params: Record<string, ParamValue>,
  detail: GeometryDetail,
  contracts?: ElementContracts,
  holes: Point2[][] = [],
  section?: ProfileSet,
): PlainGeometryResult {
  if (
    version !== 1 ||
    !ELEMENT_RECIPE_IDS.includes(recipeId as (typeof ELEMENT_RECIPE_IDS)[number])
  )
    throw new Error(`Unsupported element recipe: ${recipeId} version ${version}`)
  const parts: PlainMeshPart[] = []
  let shapeParams: JsonValue
  const addBox = (id: string, w: number, d: number, h: number, x = 0, y = 0, z = 0) => {
    parts.push({
      ...box(w, d, h),
      partId: id,
      materialSlot: 'body',
      localMatrix: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]),
    })
  }
  if (recipeId === 'pascal:cut-stock') {
    const section =
      params.section === undefined
        ? '[[[-0.5,-0.5,-0.5,0.5,0.5,0.5,0.5,-0.5]],[0,1,2,0,2,3],[0,2,1,0,3,2],"0101"]'
        : params.section
    if (holes.length || typeof section !== 'string') throw new Error('Expected a stock section')
    const length = dimension(params, 'length', 1)
    const breadth = dimension(params, 'breadth', 0.1)
    const thickness = dimension(params, 'thickness', 0.02)
    const { bevelX = 0, bevelY = 0 } = params
    if (
      typeof bevelX !== 'number' ||
      typeof bevelY !== 'number' ||
      !Number.isFinite(bevelX) ||
      !Number.isFinite(bevelY)
    )
      throw new Error('Invalid bevel')
    parts.push(cutStock(section, length, breadth, thickness, bevelX, bevelY))
    shapeParams = [section, length, breadth, thickness, bevelX, bevelY]
  } else if (ELEMENT_RECIPES[recipeId]?.layers) {
    const surface = recipeSurface(recipeId, params, contracts)
    parts.push(extrude(surface, holes))
    shapeParams = {
      axes: surfaceAxes(surface),
      frame: surface.frame,
      polygon: surface.polygon,
      thickness: surface.thickness,
    }
  } else if (recipeId === 'pascal:extruded-profile' && section) {
    if (holes.length) throw new Error('Profile does not accept analytic cuts')
    const horizontal = params.span !== undefined
    const length = dimension(params, horizontal ? 'span' : 'height', 1)
    const rise = params.rise ?? 0
    if (typeof rise !== 'number' || !Number.isFinite(rise) || rise < 0 || (!horizontal && rise))
      throw new Error('A rise requires a valid span')
    parts.push(sweepProfile(section, length, detail, horizontal, rise))
    const { material: _material, ...shape } = section
    shapeParams = { shape, length, horizontal, rise }
  } else if (recipeId === 'pascal:extruded-profile' && contracts?.hostsOpening?.[0]) {
    if (holes.length) throw new Error('Profile does not accept analytic cuts')
    const surface = contracts.hostsOpening[0]
    parts.push(extrude(surface))
    shapeParams = {
      axes: surfaceAxes(surface),
      frame: surface.frame,
      polygon: surface.polygon,
      thickness: surface.thickness,
    }
  } else {
    if (holes.length) throw new Error(`Recipe ${recipeId} does not accept analytic cuts`)
    const w = dimension(
      params,
      'width',
      recipeId === 'pascal:equipment-rack' ? 0.6 : recipeId === 'pascal:cable-tray' ? 0.3 : 1,
    )
    const d = dimension(
      params,
      'depth',
      recipeId === 'pascal:equipment-rack' ? 1.2 : recipeId === 'pascal:cable-tray' ? 3 : 1,
    )
    const h = dimension(
      params,
      'height',
      recipeId === 'pascal:equipment-rack' ? 2.2 : recipeId === 'pascal:cable-tray' ? 0.1 : 1,
    )
    shapeParams = [w, d, h]
    if (recipeId === 'pascal:box') addBox('body', w, d, h)
    if (recipeId === 'pascal:equipment-rack') {
      const t = dimension(params, 'thickness', 0.04)
      if (2 * t >= Math.min(w, d, h)) throw new Error('Rack thickness exceeds its dimensions')
      shapeParams = [w, d, h, t]
      addBox('base', w, d, t)
      addBox('top', w, d, t, 0, h - t)
      addBox('back', w - 2 * t, t, h - 2 * t, 0, t, -d / 2 + t / 2)
      for (const x of [-1, 1])
        for (const z of [-1, 1])
          addBox(`post-${x}-${z}`, t, t, h - 2 * t, (x * (w - t)) / 2, t, (z * (d - t)) / 2)
    }
    if (recipeId === 'pascal:cable-tray') {
      const t = dimension(params, 'thickness', 0.02)
      if (2 * t >= w || t >= h) throw new Error('Tray thickness exceeds its dimensions')
      shapeParams = [w, d, h, t]
      addBox('base', w, d, t)
      for (const side of [-1, 1]) addBox(`side-${side}`, t, d, h - t, (side * (w - t)) / 2, t)
    }
    if (recipeId === 'pascal:framed-opening') {
      const t = dimension(params, 'frameWidth', 0.1)
      if (2 * t >= Math.min(w, h)) throw new Error('Frame width exceeds aperture dimensions')
      const outer: Point2[] = [
        [-w / 2, 0],
        [w / 2, 0],
        [w / 2, h],
        [-w / 2, h],
      ]
      const inner: Point2[] = [
        [-w / 2 + t, t],
        [w / 2 - t, t],
        [w / 2 - t, h - t],
        [-w / 2 + t, h - t],
      ]
      parts.push(
        extrude(
          {
            surfaceId: 'front',
            frame: { origin: [0, 0, 0], uAxis: [1, 0, 0], normal: [0, 0, 1] },
            polygon: outer,
            thickness: d,
            cutMode: 'none',
          },
          [inner],
        ),
      )
      shapeParams = [w, d, h, t]
    }
    if (recipeId === 'pascal:extruded-profile') {
      const profile = params.profile ?? 'rectangle'
      if (!['rectangle', 'circle', 'semicircle'].includes(String(profile)))
        throw new Error('Unknown extrusion profile')
      const radius = dimension(params, 'radius', w / 2)
      const segments = detail === 'high' ? 64 : detail === 'medium' ? 32 : 16
      const polygon: Point2[] =
        profile === 'rectangle'
          ? [
              [-w / 2, -d / 2],
              [w / 2, -d / 2],
              [w / 2, d / 2],
              [-w / 2, d / 2],
            ]
          : Array.from(
              { length: profile === 'circle' ? segments : segments / 2 + 1 },
              (_, i): Point2 => [
                radius * Math.cos((i * Math.PI * 2) / segments),
                radius * Math.sin((i * Math.PI * 2) / segments),
              ],
            )
      // An explicit section uses the same planar contract; round profiles serve columns/pilasters.
      const surface = contracts?.hostsOpening?.[0] ?? {
        surfaceId: 'section',
        frame: {
          origin: [0, h, 0] as [number, number, number],
          uAxis: [1, 0, 0] as [number, number, number],
          normal: [0, 1, 0] as [number, number, number],
        },
        polygon,
        thickness: h,
        cutMode: 'none' as const,
      }
      parts.push(extrude(surface))
      shapeParams = {
        axes: surfaceAxes(surface),
        frame: surface.frame,
        polygon: surface.polygon,
        thickness: surface.thickness,
      }
    }
  }
  return {
    parts,
    materialSlots: [
      { slotId: 'body', default: { color: '#b8bdc5', roughness: 0.7, metalness: 0 } },
    ],
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: recipeId,
      builderVersion: version,
      detail,
      geometry: { shapeParams, cutSignature: holes },
    }),
    detail,
    depsVersion: '',
  }
}
