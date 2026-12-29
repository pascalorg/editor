import { RepeatWrapping, type Texture } from 'three'
import {
  cameraPosition,
  cameraViewMatrix,
  color,
  cos,
  dot,
  Fn,
  float,
  floor,
  fract,
  If,
  mix,
  mx_noise_float,
  normalWorldGeometry,
  positionWorld,
  select,
  sin,
  smoothstep,
  struct,
  texture,
  Var,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import type { MeshStandardNodeMaterial, Node } from 'three/webgpu'

/** Nominal world span (in metres) of one near-field texture tile at `repeat = 1`. */
export const TERRAIN_TILE_BASE_SPAN_M = 3.6

/** Coprime near-to-mid scale ratio (~15 m mid-field tiles vs 3.6 m near tiles). */
export const TERRAIN_MID_OCTAVE_RATIO = 0.24

/** Backward-compatible alias for `TERRAIN_MID_OCTAVE_RATIO`. */
export const TERRAIN_FAR_OCTAVE_RATIO = TERRAIN_MID_OCTAVE_RATIO

export type TerrainAntiTilingSamples = {
  colorNode: Node<'vec3'> | null
  normalPerturbWorld: Node<'vec3'> | null
  roughnessNode: Node<'float'> | null
  aoNode: Node<'float'> | null
}

/** True when a texture is configured for tiled repetition rather than clamped atlas lookup. */
export function isRepeatTexture(tex: Texture | null | undefined): tex is Texture {
  return Boolean(tex && tex.wrapS === RepeatWrapping && tex.wrapT === RepeatWrapping)
}

/** Resolves tiles-per-metre frequency from a texture's authoring repeat over `TERRAIN_TILE_BASE_SPAN_M`. */
export function resolveTerrainTileScale(tex: Texture | null | undefined): [number, number] {
  const rx = tex?.repeat?.x ?? 1
  const ry = tex?.repeat?.y ?? 1
  const sx = Math.min(1.5, Math.max(0.04, Math.abs(rx) / TERRAIN_TILE_BASE_SPAN_M))
  const sy = Math.min(1.5, Math.max(0.04, Math.abs(ry) / TERRAIN_TILE_BASE_SPAN_M))
  return [sx, sy]
}

/** True if at least one standard PBR terrain texture uses `RepeatWrapping`. */
export function hasTileableTerrainMaps(material: MeshStandardNodeMaterial): boolean {
  return (
    isRepeatTexture(material.map) ||
    isRepeatTexture(material.normalMap) ||
    isRepeatTexture(material.roughnessMap) ||
    isRepeatTexture(material.aoMap)
  )
}

/** CPU reference mirror of the equilateral simplex lattice and barycentric weights for unit verification. */
export function hexLatticeCpu(
  u: number,
  v: number,
): {
  vertices: [[number, number], [number, number], [number, number]]
  weights: [number, number, number]
} {
  const sx = u - v * 0.577350269
  const sy = v * 1.154700538
  const ix = Math.floor(sx)
  const iy = Math.floor(sy)
  const fx = sx - ix
  const fy = sy - iy
  const upper = fx + fy >= 1
  const v1: [number, number] = upper ? [ix + 1, iy + 1] : [ix, iy]
  const v2: [number, number] = [ix + 1, iy]
  const v3: [number, number] = [ix, iy + 1]
  const w1 = Math.max(0, upper ? fx + fy - 1 : 1 - fx - fy)
  const w2 = Math.max(0, upper ? 1 - fy : fx)
  const w3 = Math.max(0, upper ? 1 - fx : fy)
  return { vertices: [v1, v2, v3], weights: [w1, w2, w3] }
}

/** Exact inverse skew mapping an integer hex lattice vertex back into planar UV space. */
export function unskewHexVertexCpu(vx: number, vy: number): [number, number] {
  return [vx + vy * 0.5, vy * 0.866025404]
}

/** CPU reference mirror of tangent-XY counter-rotation (`R(angle)^T`) after rotated UV sampling. */
export function unrotateNormalCpu(nx: number, ny: number, angleRad: number): [number, number] {
  const c = Math.cos(angleRad)
  const s = Math.sin(angleRad)
  return [c * nx + s * ny, -s * nx + c * ny]
}

// Trig-free Dave Hoskins 2D -> 4D hash; avoids sin() periodicity across large world coordinates.
const hash42 = Fn(([pIn]: [Node<'vec2'>]) => {
  const p4 = vec4(pIn.x, pIn.y, pIn.x, pIn.y)
    .mul(vec4(0.1031, 0.103, 0.0973, 0.1099))
    .fract()
    .toVar()
  p4.addAssign(p4.dot(vec4(p4.w, p4.z, p4.x, p4.y).add(33.33)))
  return vec4(p4.x.add(p4.y), p4.y.add(p4.z), p4.z.add(p4.w), p4.x.add(p4.w))
    .mul(vec4(p4.z, p4.w, p4.x, p4.y))
    .fract()
})

const TerrainTileSampleStruct = struct({
  albedo: 'vec3',
  tangent: 'vec2',
  rough: 'float',
  ao: 'float',
})

/**
 * Samples a terrain material's repeating PBR textures using world-space stochastic hex-lattice
 * tiling (`textureSampleGrad` with explicit uniform screen derivatives), local vertex-centered
 * scale/rotation jitter, mip-footprint gradient softening at distance, contrast-preserving blend
 * weights, distance-faded world-space normal un-rotation, and non-periodic domain-warped
 * geological macro modulation.
 *
 * Uses caller-supplied uniform `dx` (`worldPos.dFdx()`) and `dy` (`worldPos.dFdy()`) and emits
 * zero `dFdx`/`dFdy`/`fwidth` calls inside dynamic control flow.
 */
export function sampleStochasticTerrainMaps(
  material: MeshStandardNodeMaterial,
  {
    worldPos,
    dx,
    dy,
  }: {
    worldPos: Node<'vec3'>
    dx: Node<'vec3'>
    dy: Node<'vec3'>
  },
): TerrainAntiTilingSamples {
  const albedoTex = isRepeatTexture(material.map) ? material.map : null
  const normalTex = isRepeatTexture(material.normalMap) ? material.normalMap : null
  const roughnessTex = isRepeatTexture(material.roughnessMap) ? material.roughnessMap : null
  const aoTex = isRepeatTexture(material.aoMap) ? material.aoMap : null
  const primaryTex = albedoTex ?? normalTex ?? roughnessTex ?? aoTex

  if (!primaryTex) {
    return { colorNode: null, normalPerturbWorld: null, roughnessNode: null, aoNode: null }
  }

  const [scaleX, scaleY] = resolveTerrainTileScale(primaryTex)
  const baseScale = vec2(scaleX, scaleY)

  // Construct each base TextureNode with an explicit UV so `updateMatrix` stays false (preventing double matrix transforms in `.sample().grad()`).
  const zeroUv = vec2(0, 0)
  const baseAlbedo = albedoTex ? texture(albedoTex, zeroUv) : null
  const baseNormal = normalTex ? texture(normalTex, zeroUv) : null
  const baseRough = roughnessTex ? texture(roughnessTex, zeroUv) : null
  const baseAo = aoTex ? texture(aoTex, zeroUv) : null

  const normalFlipSign = normalTex ? (normalTex.flipY ? 1 : -1) : 1
  const normalScaleX = material.normalScale?.x ?? 1
  const normalScaleY = (material.normalScale?.y ?? 1) * normalFlipSign

  const sampleHexOctave = (
    uvIn: Node<'vec2'>,
    dUx: Node<'vec2'>,
    dUy: Node<'vec2'>,
    blendExp: number,
  ) => {
    const skewed = vec2(uvIn.x.sub(uvIn.y.mul(0.577350269)), uvIn.y.mul(1.154700538))
    const baseId = floor(skewed)
    const f = fract(skewed)
    const upper = f.x.add(f.y).greaterThanEqual(1)

    const verts = [
      baseId.add(select(upper, vec2(1, 1), vec2(0, 0))),
      baseId.add(vec2(1, 0)),
      baseId.add(vec2(0, 1)),
    ] as const
    const rawWeights = [
      select(upper, f.x.add(f.y).sub(1), float(1).sub(f.x).sub(f.y)).max(0),
      select(upper, float(1).sub(f.y), f.x).max(0),
      select(upper, float(1).sub(f.x), f.y).max(0),
    ] as const

    const tapUvs: Node<'vec2'>[] = []
    const tapGx: Node<'vec2'>[] = []
    const tapGy: Node<'vec2'>[] = []
    const tapCos: Node<'float'>[] = []
    const tapSin: Node<'float'>[] = []
    const albedoTaps: Node<'vec3'>[] = []
    const blendRaw: Node<'float'>[] = []

    for (let i = 0; i < 3; i++) {
      const v = verts[i]!
      const h = hash42(v)
      const angle = h.z.mul(Math.PI * 2)
      const sc = h.w.mul(0.28).add(0.86).toVar()
      const c = cos(angle).toVar()
      const s = sin(angle).toVar()
      tapCos.push(c)
      tapSin.push(s)

      // Center around the vertex in unskewed UV space so rotated coordinates stay bounded at km scale.
      const center = vec2(v.x.add(v.y.mul(0.5)), v.y.mul(0.866025404))
      const localUv = uvIn.sub(center)
      const rUv = vec2(
        localUv.x.mul(c).sub(localUv.y.mul(s)),
        localUv.x.mul(s).add(localUv.y.mul(c)),
      )
        .mul(sc)
        .add(vec2(h.x, h.y))
        .toVar()
      const rGx = vec2(dUx.x.mul(c).sub(dUx.y.mul(s)), dUx.x.mul(s).add(dUx.y.mul(c))).mul(sc)
      const rGy = vec2(dUy.x.mul(c).sub(dUy.y.mul(s)), dUy.x.mul(s).add(dUy.y.mul(c))).mul(sc)
      tapUvs.push(rUv)
      tapGx.push(rGx)
      tapGy.push(rGy)

      if (baseAlbedo) {
        const aSample = baseAlbedo.sample(rUv).grad(rGx, rGy).rgb.toVar()
        albedoTaps.push(aSample)
        const luma = dot(aSample, vec3(0.299, 0.587, 0.114)).clamp(0.05, 1)
        blendRaw.push(rawWeights[i]!.mul(luma.mul(0.65).add(0.35)).pow(blendExp))
      } else {
        blendRaw.push(rawWeights[i]!.pow(blendExp))
      }
    }

    const wSum = blendRaw[0]!.add(blendRaw[1]!).add(blendRaw[2]!).max(1e-5).toVar()
    const bw = [blendRaw[0]!.div(wSum), blendRaw[1]!.div(wSum), blendRaw[2]!.div(wSum)] as const

    const albedo: Node<'vec3'> = baseAlbedo
      ? albedoTaps[0]!.mul(bw[0]).add(albedoTaps[1]!.mul(bw[1])).add(albedoTaps[2]!.mul(bw[2]))
      : vec3(1)

    let tangentXY: Node<'vec2'> = vec2(0)
    if (baseNormal) {
      let sumNx: Node<'float'> = float(0)
      let sumNy: Node<'float'> = float(0)
      let sumNz: Node<'float'> = float(0)
      for (let i = 0; i < 3; i++) {
        const nSample = baseNormal.sample(tapUvs[i]!).grad(tapGx[i]!, tapGy[i]!).rgb.mul(2).sub(1)
        const c = tapCos[i]!
        const s = tapSin[i]!
        // Counter-rotate sampled tangent XY by R(angle)^T to keep anisotropic micro-relief world-aligned.
        const rx = c.mul(nSample.x).add(s.mul(nSample.y))
        const ry = s.negate().mul(nSample.x).add(c.mul(nSample.y))
        const weight = bw[i]!
        sumNx = sumNx.add(rx.mul(weight))
        sumNy = sumNy.add(ry.mul(weight))
        sumNz = sumNz.add(nSample.z.mul(weight))
      }
      const norm = vec3(sumNx, sumNy, sumNz).normalize()
      tangentXY = vec2(norm.x.mul(normalScaleX), norm.y.mul(normalScaleY))
    }

    const rough: Node<'float'> = baseRough
      ? baseRough
          .sample(tapUvs[0]!)
          .grad(tapGx[0]!, tapGy[0]!)
          .g.mul(bw[0])
          .add(baseRough.sample(tapUvs[1]!).grad(tapGx[1]!, tapGy[1]!).g.mul(bw[1]))
          .add(baseRough.sample(tapUvs[2]!).grad(tapGx[2]!, tapGy[2]!).g.mul(bw[2]))
      : float(1)

    const ao: Node<'float'> = baseAo
      ? baseAo
          .sample(tapUvs[0]!)
          .grad(tapGx[0]!, tapGy[0]!)
          .r.mul(bw[0])
          .add(baseAo.sample(tapUvs[1]!).grad(tapGx[1]!, tapGy[1]!).r.mul(bw[1]))
          .add(baseAo.sample(tapUvs[2]!).grad(tapGx[2]!, tapGy[2]!).r.mul(bw[2]))
      : float(1)

    return { albedo, tangentXY, rough, ao }
  }

  // Wrap dual-octave `If` gating in `Fn(...)` so TSL has an active StackNode during graph build.
  const evaluateTiled = Fn(([posIn, dxIn, dyIn]: [Node<'vec3'>, Node<'vec3'>, Node<'vec3'>]) => {
    const uvNear = posIn.xz.mul(baseScale).toVar()
    const dNearX = dxIn.xz.mul(baseScale).toVar()
    const dNearY = dyIn.xz.mul(baseScale).toVar()
    const uvMid = uvNear.mul(TERRAIN_MID_OCTAVE_RATIO).toVar()

    const dist = posIn.sub(cameraPosition).length().toVar()
    const midMix = smoothstep(18, 110, dist).toVar()
    // Keep mid/far mip gradients at or above pixel footprint so small mineral flecks dissolve into organic earth tones rather than polka-dot blobs.
    const farDist = smoothstep(50, 420, dist).toVar()
    const midGradBoost = mix(0.65, 4.2, farDist).toVar()
    const dMidX = dNearX.mul(midGradBoost).toVar()
    const dMidY = dNearY.mul(midGradBoost).toVar()

    const nearAlbedo = vec3(1).toVar()
    const midAlbedo = vec3(1).toVar()
    const nearTangent = vec2(0).toVar()
    const midTangent = vec2(0).toVar()
    const nearRough = float(1).toVar()
    const midRough = float(1).toVar()
    const nearAo = float(1).toVar()
    const midAo = float(1).toVar()

    If(midMix.lessThan(1), () => {
      const oct = sampleHexOctave(uvNear, dNearX, dNearY, 3.5)
      if (baseAlbedo) nearAlbedo.assign(oct.albedo)
      if (baseNormal) nearTangent.assign(oct.tangentXY)
      if (baseRough) nearRough.assign(oct.rough)
      if (baseAo) nearAo.assign(oct.ao)
    })

    If(midMix.greaterThan(0), () => {
      const oct = sampleHexOctave(uvMid, dMidX, dMidY, 2.2)
      if (baseAlbedo) midAlbedo.assign(oct.albedo)
      if (baseNormal) midTangent.assign(oct.tangentXY)
      if (baseRough) midRough.assign(oct.rough)
      if (baseAo) midAo.assign(oct.ao)
    })

    const normalFade = mix(float(1), float(0.45), midMix).mul(smoothstep(320, 45, dist))
    return TerrainTileSampleStruct(
      mix(nearAlbedo, midAlbedo, midMix),
      mix(nearTangent, midTangent, midMix).mul(normalFade),
      mix(nearRough, midRough, midMix),
      mix(nearAo, midAo, midMix),
    )
  })

  const tiledOut = Var(evaluateTiled(worldPos, dx, dy))

  // Non-periodic domain-warped geological macro modulation across 20 m–2.6 km hills.
  const warpX = mx_noise_float(worldPos.mul(0.008))
  const warpZ = mx_noise_float(worldPos.mul(0.008).add(vec3(31, 0, -19)))
  const macroPos = worldPos.add(vec3(warpX.mul(24), float(0), warpZ.mul(24)))
  const macroCoarse = mx_noise_float(macroPos.mul(0.0055))
  const macroMed = mx_noise_float(macroPos.mul(0.017).add(vec3(17, 0, -23)))
  const macroDetail = mx_noise_float(macroPos.mul(0.048).add(vec3(-11, 5, 29)))
  const macro = macroCoarse
    .mul(0.48)
    .add(macroMed.mul(0.34))
    .add(macroDetail.mul(0.18))
    .clamp(-1, 1)
    .toVar()
  const elev = smoothstep(0, 65, worldPos.y).mul(0.12)

  let colorNode: Node<'vec3'> | null = null
  if (baseAlbedo) {
    const matTint = color(material.color.clone())
    const blended = (tiledOut.get('albedo') as Node<'vec3'>).mul(matTint)
    const tonalScale = macro.mul(0.24).add(1).add(elev)
    const hueShift = vec3(1).add(vec3(0.06, 0.02, -0.05).mul(macro))
    colorNode = blended.mul(tonalScale).mul(hueShift)
  }

  let normalPerturbWorld: Node<'vec3'> | null = null
  if (baseNormal) {
    const tXY = (tiledOut.get('tangent') as Node<'vec2'>).toVar()
    const n = normalWorldGeometry
    const tangent = vec3(n.y, n.x.negate(), float(1e-4)).normalize().toVar()
    const bitangent = tangent.cross(n).normalize()
    normalPerturbWorld = tangent.mul(tXY.x).add(bitangent.mul(tXY.y))
  }

  const roughnessNode: Node<'float'> | null = baseRough
    ? (tiledOut.get('rough') as Node<'float'>)
        .mul(float(material.roughness ?? 1))
        .add(macro.mul(0.08))
        .clamp(0.05, 1)
    : null

  const aoNode: Node<'float'> | null = baseAo
    ? (tiledOut.get('ao') as Node<'float'>).clamp(0, 1)
    : null

  return { colorNode, normalPerturbWorld, roughnessNode, aoNode }
}

/**
 * Applies world-space stochastic hex-lattice anti-tiling directly to flat or non-procedural textured
 * `Site` ground materials so all parcel geometries share the same seamless multi-scale ground finish.
 */
export function applyTerrainAntiTiling(material: MeshStandardNodeMaterial): void {
  const p = positionWorld
  const dx = p.dFdx().toVar()
  const dy = p.dFdy().toVar()
  const tiled = sampleStochasticTerrainMaps(material, { worldPos: p, dx, dy })
  if (tiled.colorNode) material.colorNode = tiled.colorNode
  if (tiled.normalPerturbWorld) {
    material.normalNode = normalWorldGeometry
      .add(tiled.normalPerturbWorld)
      .normalize()
      .transformDirection(cameraViewMatrix)
  }
  if (tiled.roughnessNode) material.roughnessNode = tiled.roughnessNode
  if (tiled.aoNode) {
    material.aoNode = tiled.aoNode
      .sub(1)
      .mul(float(material.aoMapIntensity ?? 1))
      .add(1)
  }
}
