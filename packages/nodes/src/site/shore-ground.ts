import type { EnvironmentBiome, SiteEnvironment, SiteWater } from '@pascal-app/core'
import { Color } from 'three'
import {
  color,
  Fn,
  float,
  fwidth,
  If,
  materialColor,
  mix,
  mx_fractal_noise_float,
  mx_noise_float,
  normalViewGeometry,
  normalWorldGeometry,
  positionWorld,
  smoothstep,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import { type MeshLambertNodeMaterial, MeshStandardNodeMaterial, type Node } from 'three/webgpu'
import {
  cliffColor,
  cliffGeologyFields,
  cliffReliefHeight,
  DEFAULT_CLIFF_BASE_HEX,
  reliefNormalFromHeight,
  terrainSlopeRockMaskNode,
} from './cliff-rock'

const CLIFF_SCREE = color('#786f58')

type BiomeVisuals = {
  groundHex: string
  rockHex: string
  sandHex: string
  mossStrength: number
  snowLineY?: number
}

const BIOME_VISUALS: Record<Exclude<EnvironmentBiome, 'default'>, BiomeVisuals> = {
  temperate: {
    groundHex: '#5f8b3e',
    rockHex: '#7d7a74',
    sandHex: '#c8bc9d',
    mossStrength: 0.45,
  },
  mediterranean: {
    groundHex: '#8d8b55',
    rockHex: '#a89c87',
    sandHex: '#d8c7a0',
    mossStrength: 0.2,
  },
  alpine: {
    groundHex: '#4b6842',
    rockHex: '#6c7078',
    sandHex: '#9d9a92',
    mossStrength: 0.25,
    snowLineY: 88,
  },
  desert: {
    groundHex: '#dfd0b2',
    rockHex: '#a86844',
    sandHex: '#e9dcc0',
    mossStrength: 0,
  },
  tropical: {
    groundHex: '#46823a',
    rockHex: '#5c5a57',
    sandHex: '#e6d8b5',
    mossStrength: 0.55,
  },
}

export function biomeVisuals(biome: string | undefined): BiomeVisuals | undefined {
  return biome && Object.hasOwn(BIOME_VISUALS, biome)
    ? BIOME_VISUALS[biome as keyof typeof BIOME_VISUALS]
    : undefined
}

/**
 * Whether the site says what lies round its lot: water, a horizon relief, a surveyed one, or a
 * climate. A site that says none keeps the plain ground and the flat horizon disc.
 */
export function hasLandscape(site: { water?: SiteWater; environment?: SiteEnvironment }): boolean {
  const { water, environment } = site
  return Boolean(
    water ||
      (environment?.surround && environment.surround !== 'auto') ||
      environment?.surroundDem ||
      (environment?.biome && environment.biome !== 'default'),
  )
}

/**
 * Colours a ground by where it stands, the lot and the landscape round it alike: the climate's
 * tint, rock on steep slopes, sand and a wet line by the water, a blue-grey bed under it, and snow
 * over the alpine line. Everything is read from the fragment's world position and slope, so the
 * two surfaces meet at the property line without a seam.
 */
export function applyShoreGround(
  material: MeshLambertNodeMaterial | MeshStandardNodeMaterial,
  { water, biome }: { water?: SiteWater; biome?: string },
): void {
  const biomeDef = biomeVisuals(biome)
  const slopeMask = terrainSlopeRockMaskNode()
  let groundCol: Node<'vec3'> = materialColor as unknown as Node<'vec3'>

  if (biomeDef) {
    const broadVar = mx_fractal_noise_float(positionWorld.mul(0.012), 3, 2.05, 0.5)
      .mul(0.5)
      .add(0.5)
    const light = new Color(biomeDef.groundHex)
    const dark = light.clone().multiplyScalar(biome === 'desert' ? 0.91 : 0.82)
    groundCol = mix(
      color(`#${dark.getHexString()}`),
      color(`#${light.getHexString()}`),
      broadVar,
    ) as Node<'vec3'>
  }

  // One low-frequency moisture field bends the strandline and shifts the grass transition.
  const footprint = fwidth(positionWorld).length().toVar()
  const moisture = mx_noise_float(positionWorld.xz.mul(0.031))
    .add(mx_noise_float(positionWorld.xz.mul(0.113)).mul(0.38))
    .clamp(-1, 1)
    .toVar()
  const grain = Fn(([visible]: [Node<'float'>]) => {
    const value = float(0).toVar()
    If(visible.greaterThan(0.01), () => {
      const q = positionWorld.xz
      const rotated = vec2(q.dot(vec2(0.8, 0.6)), q.dot(vec2(-0.6, 0.8)))
      value.assign(mx_noise_float(rotated.mul(vec2(2.7, 4.1))).mul(visible))
    })
    return value
  })(smoothstep(0.035, 0.12, footprint).oneMinus()).toVar()

  const h = water ? positionWorld.y.sub(water.levelM) : null
  const gentle = smoothstep(0.69, 0.94, normalWorldGeometry.y)
  const beach = water?.shoreStyle === 'beach' || biome === 'tropical' || biome === 'desert'
  const wet = h
    ? beach
      ? smoothstep(0, 0.45, h.mul(moisture.mul(0.14).add(1))).oneMinus()
      : smoothstep(0.04, 1.42, h.sub(moisture.mul(0.46))).oneMinus()
    : float(0)
  if (h && beach) {
    const sandZone = smoothstep(0.85, 6.4, h.add(moisture.mul(2.6)))
      .oneMinus()
      .mul(gentle)
    const sand = color(biomeDef?.sandHex ?? '#d8c7a0').mul(moisture.mul(-0.12).add(1))
    groundCol = mix(groundCol, sand, sandZone) as Node<'vec3'>
  }
  if (h || biomeDef) {
    groundCol = groundCol.mul(grain.mul(0.15).add(moisture.mul(0.06)).add(1))
  }

  // Evaluate the fracture field once, only on exposed rock. Differentiate its result in uniform
  // control flow, outside the steep-face branch.
  const rock = Fn(([mask]: [Node<'float'>]) => {
    const value = vec4(0).toVar()
    If(mask.greaterThan(0.001), () => {
      const fields = cliffGeologyFields()
      value.assign(
        vec4(
          cliffColor(
            fields,
            biomeDef?.rockHex ?? DEFAULT_CLIFF_BASE_HEX,
            biomeDef?.mossStrength ?? 0.45,
          ),
          cliffReliefHeight(fields),
        ),
      )
    })
    return value
  })(slopeMask).toVar()
  // A collar of earthy scree between the grass and the exposed stone.
  const screeBand = slopeMask.mul(float(1).sub(slopeMask)).mul(4)
  let finalCol: Node<'vec3'> = mix(groundCol, rock.rgb, slopeMask)
  finalCol = mix(finalCol, CLIFF_SCREE, screeBand.mul(0.28)) as Node<'vec3'>

  if (h) {
    const darkening = mix(vec3(0.78), vec3(0.59, 0.64, 0.69), gentle)
    finalCol = mix(finalCol, finalCol.mul(darkening), wet)
    // Submerged sediment converges to a diffuse blue-grey floor: a flat bed would otherwise
    // reflect a second sun through the water.
    if (beach)
      finalCol = mix(finalCol, color('#245066'), smoothstep(0.35, 3.2, h.negate())) as Node<'vec3'>
  }

  if (biomeDef?.snowLineY !== undefined) {
    const snowNoise = mx_fractal_noise_float(positionWorld.mul(0.018), 3, 2.1, 0.5).mul(18)
    const altMask = smoothstep(
      biomeDef.snowLineY - 16,
      biomeDef.snowLineY + 26,
      positionWorld.y.add(snowNoise),
    )
    const snowSlope = smoothstep(0.45, 0.78, normalWorldGeometry.y)
    finalCol = mix(finalCol, color('#e9eef2'), altMask.mul(snowSlope).mul(0.92)) as Node<'vec3'>
  }
  material.colorNode = finalCol

  if (!(material instanceof MeshStandardNodeMaterial)) return
  // The relief is finer than the ambient occlusion reads, and costs its whole noise there again.
  material.userData.skipPrepassDetail = true
  material.normalNode = mix(
    normalViewGeometry.normalize(),
    reliefNormalFromHeight(rock.a, 1.15),
    slopeMask,
  ).normalize()
  let roughness: Node<'float'> = mix(float(material.roughness), float(0.95), slopeMask)
  if (h) {
    // A satin sheen on wet sand, without mirroring the sun along the entire coast.
    roughness = beach
      ? mix(roughness, mix(0.68, 0.46, wet), smoothstep(1.4, 1.9, h).oneMinus().mul(gentle))
      : mix(roughness, float(0.49), wet.mul(0.92))
    roughness = mix(roughness, float(0.96), smoothstep(0.15, 1.4, h.negate()))
  }
  material.roughnessNode = roughness
}
