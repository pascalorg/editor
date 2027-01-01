import type { SiteNode } from '@pascal-app/core'
import {
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  LinearFilter,
  RGBAFormat,
  UnsignedByteType,
} from 'three'
import {
  cameraViewMatrix,
  color,
  Fn,
  float,
  fwidth,
  If,
  materialColor,
  materialNormal,
  materialRoughness,
  mix,
  mx_noise_float,
  normalViewGeometry,
  normalWorldGeometry,
  positionWorld,
  smoothstep,
  texture,
  uv,
  vec2,
  vec3,
} from 'three/tsl'
import type { MeshPhysicalNodeMaterial, Node } from 'three/webgpu'
import { hasTileableTerrainMaps, sampleStochasticTerrainMaps } from './terrain-tiling'

type Zone = NonNullable<SiteNode['terrainZones']>[number]
const finishes = new Map<string, [string, number]>([
  ['gravel', ['#9d9688', 0.83]],
  ['earth', ['#827151', 0.94]],
  ['moss', ['#65714a', 0.98]],
  ['rock', ['#b39876', 0.76]],
])

const ZONE_TEXTURE_SIZE = 256

type ZoneSlot = { color: string; rough: number; spec: number }

export type BakedTerrainZones = {
  minX: number
  minZ: number
  width: number
  height: number
  slots: ZoneSlot[]
  weightsMap: DataTexture | null
  colorAlphaMap: DataTexture | null
  roughSpecMap: DataTexture | null
  dispose: () => void
}

function smoothstepCpu(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

// Only distances in the smoothstep band affect the result. Rasterize that band
// once per scanline and keep winding parity for the saturated interior.
function polygonSdf(polygon: ReadonlyArray<readonly [number, number]>, softness: number) {
  const edges = polygon.map(([ax, az], i) => {
    const [bx, bz] = polygon[(i + 1) % polygon.length]!
    const ex = bx - ax
    const ez = bz - az
    return {
      ax,
      az,
      bx,
      bz,
      ex,
      ez,
      lengthSq: ex * ex + ez * ez,
      minX: Math.min(ax, bx) - softness,
      maxX: Math.max(ax, bx) + softness,
      minZ: Math.min(az, bz) - softness,
      maxZ: Math.max(az, bz) + softness,
    }
  })
  const best = new Float64Array(ZONE_TEXTURE_SIZE)
  const crossings: number[] = []
  let row = NaN
  let next = 0
  let inside = false

  return (x: number, z: number, column: number, left: number, width: number) => {
    if (row !== z) {
      row = z
      next = crossings.length = 0
      best.fill(Infinity)
      for (const edge of edges) {
        if (z < edge.minZ || z > edge.maxZ) continue
        const { ax, az, bx, bz, ex, ez, lengthSq } = edge
        if (bz > z !== az > z) crossings.push(((ax - bx) * (z - bz)) / (az - bz) + bx)
        const first = Math.max(0, Math.floor(((edge.minX - left) * best.length) / width))
        const end = Math.min(best.length, Math.ceil(((edge.maxX - left) * best.length) / width))
        for (let i = first; i < end; i++) {
          const px = left + ((i + 0.5) * width) / best.length
          const t =
            lengthSq > 1e-8
              ? Math.min(1, Math.max(0, ((px - ax) * ex + (z - az) * ez) / lengthSq))
              : 0
          const dx = px - (ax + ex * t)
          const dz = z - (az + ez * t)
          best[i] = Math.min(best[i]!, dx * dx + dz * dz)
        }
      }
      crossings.sort((a, b) => a - b)
      inside = crossings.length % 2 !== 0
    }
    // Both texture layouts visit each row in ascending x order.
    while (next < crossings.length && x >= crossings[next]!) {
      inside = !inside
      next++
    }
    const distance = Math.sqrt(best[column]!)
    return inside ? -distance : distance
  }
}

/**
 * Pre-bakes static `terrainZones` SDF polygon and circle weights into a 256×256 RGBA `DataTexture`
 * (using the 4 channels for up to 4 distinct zone finishes, or premultiplied RGBA + rough/spec
 * textures if >4 distinct finishes exist) so fragments pay a single bilinear lookup instead of
 * unrolling polygon edge loops.
 */
export function bakeTerrainZonesTexture(zones: readonly Zone[]): BakedTerrainZones | null {
  if (!zones.length) return null
  const slots: ZoneSlot[] = []
  const slotByKey = new Map<string, number>()
  const compiled: Array<{
    slot: number
    color: Color
    rough: number
    spec: number
    softness: number
    strength: number
    minX: number
    maxX: number
    minZ: number
    maxZ: number
    sdf: ReturnType<typeof polygonSdf>
  }> = []

  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY

  for (const zone of zones) {
    const area = zone.area
    if (area.kind !== 'circle' && area.polygon.length < 3) continue
    const [defaultTint, rough] = finishes.get(zone.surface) ?? finishes.get('earth')!
    const tint = zone.color ?? defaultTint
    const spec = zone.surface === 'rock' || zone.surface === 'gravel' ? 0.48 : 0.29
    const key = `${tint}|${rough}|${spec}`
    let slot = slotByKey.get(key)
    if (slot === undefined) {
      slot = slots.length
      slotByKey.set(key, slot)
      slots.push({ color: tint, rough, spec })
    }
    const softness = zone.softnessM ?? 1
    const strength = zone.strength ?? 1
    if (area.kind === 'circle') {
      const r = area.radiusM
      const zMinX = area.x - r - softness
      const zMaxX = area.x + r + softness
      const zMinZ = area.z - r - softness
      const zMaxZ = area.z + r + softness
      minX = Math.min(minX, zMinX)
      maxX = Math.max(maxX, zMaxX)
      minZ = Math.min(minZ, zMinZ)
      maxZ = Math.max(maxZ, zMaxZ)
      compiled.push({
        slot,
        color: new Color(tint),
        rough,
        spec,
        softness,
        strength,
        minX: zMinX,
        maxX: zMaxX,
        minZ: zMinZ,
        maxZ: zMaxZ,
        sdf: (x, z) => Math.hypot(x - area.x, z - area.z) - r,
      })
    } else {
      let pMinX = Number.POSITIVE_INFINITY
      let pMinZ = Number.POSITIVE_INFINITY
      let pMaxX = Number.NEGATIVE_INFINITY
      let pMaxZ = Number.NEGATIVE_INFINITY
      for (const [px, pz] of area.polygon) {
        pMinX = Math.min(pMinX, px)
        pMaxX = Math.max(pMaxX, px)
        pMinZ = Math.min(pMinZ, pz)
        pMaxZ = Math.max(pMaxZ, pz)
      }
      const zMinX = pMinX - softness
      const zMaxX = pMaxX + softness
      const zMinZ = pMinZ - softness
      const zMaxZ = pMaxZ + softness
      minX = Math.min(minX, zMinX)
      maxX = Math.max(maxX, zMaxX)
      minZ = Math.min(minZ, zMinZ)
      maxZ = Math.max(maxZ, zMaxZ)
      compiled.push({
        slot,
        color: new Color(tint),
        rough,
        spec,
        softness,
        strength,
        minX: zMinX,
        maxX: zMaxX,
        minZ: zMinZ,
        maxZ: zMaxZ,
        sdf: polygonSdf(area.polygon, softness),
      })
    }
  }

  if (!compiled.length) return null

  // Pad by at least 2 texels on each side so border texels are guaranteed zero and ClampToEdge
  // returns zero weight everywhere outside the zones' bounding box.
  const rawW = Math.max(1, maxX - minX)
  const rawH = Math.max(1, maxZ - minZ)
  const padX = Math.max(0.5, (rawW / (ZONE_TEXTURE_SIZE - 4)) * 2)
  const padZ = Math.max(0.5, (rawH / (ZONE_TEXTURE_SIZE - 4)) * 2)
  minX -= padX
  maxX += padX
  minZ -= padZ
  maxZ += padZ
  const width = maxX - minX
  const height = maxZ - minZ
  const size = ZONE_TEXTURE_SIZE

  const configure = (data: Uint8Array) => {
    const tex = new DataTexture(data, size, size, RGBAFormat, UnsignedByteType)
    tex.minFilter = LinearFilter
    tex.magFilter = LinearFilter
    tex.wrapS = ClampToEdgeWrapping
    tex.wrapT = ClampToEdgeWrapping
    tex.generateMipmaps = false
    tex.needsUpdate = true
    return tex
  }

  if (slots.length <= 4) {
    const bytes = new Uint8Array(size * size * 4)
    for (let j = 0; j < size; j++) {
      const z = minZ + ((j + 0.5) * height) / size
      for (let i = 0; i < size; i++) {
        const x = minX + ((i + 0.5) * width) / size
        let w0 = 0
        let w1 = 0
        let w2 = 0
        let w3 = 0
        for (const entry of compiled) {
          if (x < entry.minX || x > entry.maxX || z < entry.minZ || z > entry.maxZ) continue
          const sdf = entry.sdf(x, z, i, minX, width)
          const rawW =
            entry.softness > 0
              ? 1 - smoothstepCpu(-entry.softness, entry.softness, sdf)
              : sdf <= 0
                ? 1
                : 0
          const w = rawW * entry.strength
          if (w <= 0) continue
          const inv = 1 - w
          w0 *= inv
          w1 *= inv
          w2 *= inv
          w3 *= inv
          if (entry.slot === 0) w0 += w
          else if (entry.slot === 1) w1 += w
          else if (entry.slot === 2) w2 += w
          else w3 += w
        }
        const offset = (j * size + i) * 4
        bytes[offset] = Math.round(Math.min(1, Math.max(0, w0)) * 255)
        bytes[offset + 1] = Math.round(Math.min(1, Math.max(0, w1)) * 255)
        bytes[offset + 2] = Math.round(Math.min(1, Math.max(0, w2)) * 255)
        bytes[offset + 3] = Math.round(Math.min(1, Math.max(0, w3)) * 255)
      }
    }
    const weightsMap = configure(bytes)
    return {
      minX,
      minZ,
      width,
      height,
      slots,
      weightsMap,
      colorAlphaMap: null,
      roughSpecMap: null,
      dispose: () => weightsMap.dispose(),
    }
  }

  const colorBytes = new Uint8Array(size * size * 4)
  const roughSpecBytes = new Uint8Array(size * size * 4)
  for (let j = 0; j < size; j++) {
    const z = minZ + ((j + 0.5) * height) / size
    for (let i = 0; i < size; i++) {
      const x = minX + ((i + 0.5) * width) / size
      let alpha = 0
      let pr = 0
      let pg = 0
      let pb = 0
      let pRough = 0
      let pSpec = 0
      for (const entry of compiled) {
        if (x < entry.minX || x > entry.maxX || z < entry.minZ || z > entry.maxZ) continue
        const sdf = entry.sdf(x, z, i, minX, width)
        const rawW =
          entry.softness > 0
            ? 1 - smoothstepCpu(-entry.softness, entry.softness, sdf)
            : sdf <= 0
              ? 1
              : 0
        const w = rawW * entry.strength
        if (w <= 0) continue
        const inv = 1 - w
        alpha = alpha * inv + w
        pr = pr * inv + entry.color.r * w
        pg = pg * inv + entry.color.g * w
        pb = pb * inv + entry.color.b * w
        pRough = pRough * inv + entry.rough * w
        pSpec = pSpec * inv + entry.spec * w
      }
      const offset = (j * size + i) * 4
      colorBytes[offset] = Math.round(Math.min(1, Math.max(0, pr)) * 255)
      colorBytes[offset + 1] = Math.round(Math.min(1, Math.max(0, pg)) * 255)
      colorBytes[offset + 2] = Math.round(Math.min(1, Math.max(0, pb)) * 255)
      colorBytes[offset + 3] = Math.round(Math.min(1, Math.max(0, alpha)) * 255)
      roughSpecBytes[offset] = Math.round(Math.min(1, Math.max(0, pRough)) * 255)
      roughSpecBytes[offset + 1] = Math.round(Math.min(1, Math.max(0, pSpec)) * 255)
      roughSpecBytes[offset + 2] = 0
      roughSpecBytes[offset + 3] = 255
    }
  }
  const colorAlphaMap = configure(colorBytes)
  const roughSpecMap = configure(roughSpecBytes)
  return {
    minX,
    minZ,
    width,
    height,
    slots,
    weightsMap: null,
    colorAlphaMap,
    roughSpecMap,
    dispose: () => {
      colorAlphaMap.dispose()
      roughSpecMap.dispose()
    },
  }
}

export function applyTerrainFinish(
  material: MeshPhysicalNodeMaterial,
  site: Pick<SiteNode, 'terrainZones' | 'water'>,
  rockColor: string,
) {
  material.userData.skipPrepassDetail = true
  const p = positionWorld
  const n = normalWorldGeometry
  const cliff = smoothstep(0.52, 0.84, n.y).oneMinus().toVar()
  // Deduplicate screen-space derivatives across color, normal, roughness, and AO graphs.
  const dx = p.dFdx().toVar()
  const dy = p.dFdy().toVar()
  const footprint = vec3(fwidth(p.x), fwidth(p.y), fwidth(p.z)).length().toVar()
  // Fade each relief band before a pixel spans half its shortest feature.
  const resolved = (frequency: number) => smoothstep(0.18, 0.5, footprint.mul(frequency)).oneMinus()
  const facetsVisible = resolved(0.65).toVar()
  const bedsVisible = resolved(2.4).toVar()
  const gritVisible = resolved(6).toVar()
  const moisture = mx_noise_float(p.mul(0.018))
    .add(mx_noise_float(p.mul(0.048)).mul(0.35))
    .clamp(-1, 1)
    .toVar()

  // Gate detail & cliff Perlin octaves behind visibility/cliff weights. Pass visibility and cliff
  // factors as Fn parameters so `footprint` (`fwidth(p)`) always evaluates once in uniform control
  // flow before any conditional branch, and keep all `dFdx`/`dFdy` calls in uniform control flow.
  const grit = Fn(([vis]: [Node<'float'>]) => {
    const out = float(0).toVar()
    If(vis.greaterThan(0.01), () => {
      out.assign(mx_noise_float(p.mul(6)))
    })
    return out
  })(gritVisible).toVar()

  const sand = Fn(([vis]: [Node<'float'>]) => {
    const out = float(0).toVar()
    If(vis.greaterThan(0.01), () => {
      out.assign(mx_noise_float(p.mul(2.15).add(vec3(11, 3, 5))))
    })
    return out
  })(bedsVisible).toVar()

  const turf = Fn(([vis, cl]: [Node<'float'>, Node<'float'>]) => {
    const out = float(0).toVar()
    If(vis.greaterThan(0.01).and(cl.lessThan(0.99)), () => {
      out.assign(mx_noise_float(p.mul(0.65)))
    })
    return out
  })(facetsVisible, cliff).toVar()

  const facets = Fn(([vis, cl]: [Node<'float'>, Node<'float'>]) => {
    const out = float(0).toVar()
    If(cl.greaterThan(0.01).and(vis.greaterThan(0.01)), () => {
      const block = mx_noise_float(p.mul(0.48))
      out.assign(block.pow2().add(0.014).sqrt())
    })
    return out
  })(facetsVisible, cliff).toVar()

  // Evaluate cliff terms once into a packed vec3(stoneMod, sediment, cavityBase) so color,
  // normal, and AO share them with zero duplicate noise work.
  const cliffStats = Fn(([cl, beds]: [Node<'float'>, Node<'float'>]) => {
    const bedsVal = beds.toVar()
    const stoneMod = float(1).toVar()
    const sed = float(0).toVar()
    const cav = float(0).toVar()
    If(cl.greaterThan(0.01), () => {
      const fold = mx_noise_float(p.mul(0.085)).toVar()
      const bedChip = float(0).toVar()
      If(bedsVal.greaterThan(0.01), () => {
        const chips = mx_noise_float(vec3(p.x.mul(1.05), p.y.mul(1.65), p.z.mul(1.25))).toVar()
        const phase = p.y
          .mul(3.2)
          .add(fold.mul(4.5))
          .add(mx_noise_float(p.mul(0.32)).mul(0.65))
        // Folded, discontinuous beds. Softer lenses weather out between hard strata.
        const lens = mx_noise_float(vec3(p.x.mul(0.23), p.y.mul(0.67), p.z.mul(0.29))).toVar()
        const bed = phase.add(lens.mul(1.4)).sin().mul(0.62).add(lens.mul(0.74)).toVar()
        const ledge = smoothstep(-0.55, 0.55, bed)
        const seam = smoothstep(0.06, 0.58, bed.add(0.72).abs()).oneMinus()
        const joint = mx_noise_float(vec3(p.x.mul(0.48), p.y.mul(0.075), p.z.mul(0.42)).add(fold))
        const fissure = smoothstep(0.025, 0.19, joint.abs()).oneMinus()
        sed.assign(ledge.mul(0.095).sub(fissure.mul(0.064)).add(chips.mul(0.075)))
        cav.assign(fissure.mul(0.28).add(seam.mul(0.19)))
        bedChip.assign(bed.mul(0.14).add(chips.mul(0.16)).mul(bedsVal))
      })
      // Broad tilted beds stay legible on the surrounding headland after chips fade.
      const bedding = p.y.mul(0.86).add(p.x.mul(0.054)).add(fold.mul(2.8)).sin()
      stoneMod.assign(bedChip.add(fold.mul(0.17)).add(bedding.mul(0.12).mul(facetsVisible)).add(1))
    })
    return vec3(stoneMod, sed, cav)
  })(cliff, bedsVisible).toVar()
  const stone = color(rockColor).mul(cliffStats.x)

  const tiled = hasTileableTerrainMaps(material)
    ? sampleStochasticTerrainMaps(material, { worldPos: p, dx, dy })
    : null
  let ground: Node<'vec3'> = tiled?.colorNode ?? (materialColor.rgb as Node<'vec3'>)
  let groundRoughness = mix(0.7, 0.96, (tiled?.roughnessNode ?? materialRoughness).clamp())
  let groundSpecular: Node<'float'> = float(0.29)
  const bakedZones = bakeTerrainZonesTexture(site.terrainZones ?? [])
  if (bakedZones) {
    material.addEventListener('dispose', () => bakedZones.dispose())
    const zoneUv = p.xz
      .sub(vec2(bakedZones.minX, bakedZones.minZ))
      .div(vec2(bakedZones.width, bakedZones.height))
    if (bakedZones.weightsMap) {
      const w = texture(bakedZones.weightsMap, zoneUv).toVar()
      const total = w.x.add(w.y).add(w.z).add(w.w).clamp(0, 1)
      const keep = total.oneMinus()
      ground = ground.mul(keep)
      groundRoughness = groundRoughness.mul(keep)
      groundSpecular = groundSpecular.mul(keep)
      const channels = [w.x, w.y, w.z, w.w] as const
      for (let i = 0; i < bakedZones.slots.length; i++) {
        const slot = bakedZones.slots[i]!
        const ch = channels[i]!
        ground = ground.add(color(slot.color).mul(ch))
        groundRoughness = groundRoughness.add(ch.mul(slot.rough))
        groundSpecular = groundSpecular.add(ch.mul(slot.spec))
      }
    } else if (bakedZones.colorAlphaMap && bakedZones.roughSpecMap) {
      const ca = texture(bakedZones.colorAlphaMap, zoneUv).toVar()
      const rs = texture(bakedZones.roughSpecMap, zoneUv).toVar()
      const keep = ca.w.clamp(0, 1).oneMinus()
      ground = ground.mul(keep).add(ca.rgb)
      groundRoughness = groundRoughness.mul(keep).add(rs.x)
      groundSpecular = groundSpecular.mul(keep).add(rs.y)
    }
  }
  const wet = site.water
    ? smoothstep(site.water.levelM, site.water.levelM + 1.4, p.y).oneMinus()
    : float(0)
  const biome = vec3(1).add(vec3(0.23, 0.08, -0.1).mul(moisture))
  const dryColor = mix(ground.mul(biome), stone, cliff).mul(
    grit.mul(gritVisible).mul(0.14).add(sand.mul(bedsVisible).mul(0.13)).add(1),
  )
  material.colorNode = dryColor.clamp(0.0212, 0.896).mul(wet.mul(-0.34).add(1))
  material.metalnessNode = float(0)
  material.diffuseRoughnessNode = mix(0.93, 0.12, wet)
  material.specularIntensityNode = mix(mix(groundSpecular, 0.49, cliff), 0.98, wet)

  // Reconstruct the world-space surface gradient from screen derivatives. Differentiate
  // heights alone: distance fades and biome weights are not part of the relief.
  const rx = dy.cross(n)
  const ry = n.cross(dx)
  const det = dx.dot(rx)
  const gradient = (height: Node<'float'>) => rx.mul(height.dFdx()).add(ry.mul(height.dFdy()))
  const coarse = mix(gradient(turf).mul(0.09), gradient(facets).mul(0.32), cliff)
  const fine = gradient(cliffStats.y)
    .mul(cliff)
    .add(gradient(sand).mul(mix(0.034, 0.075, cliff)))
    .mul(bedsVisible)
  const film = mix(1, 0.16, wet)
  const slope = coarse
    .mul(facetsVisible)
    .add(fine)
    .add(gradient(grit).mul(0.018).mul(gritVisible))
    .mul(det.sign().div(det.abs().max(1e-10)))
    .mul(film)
  const worldGroundNormal = tiled?.normalPerturbWorld
    ? n.sub(slope).add(tiled.normalPerturbWorld.mul(cliff.oneMinus()).mul(film)).normalize()
    : n.sub(slope).normalize()
  const normal = worldGroundNormal.transformDirection(cameraViewMatrix)
  material.normalNode =
    !tiled?.normalPerturbWorld && (material.normalMap || material.bumpMap)
      ? normal
          .add(materialNormal.sub(normalViewGeometry).mul(cliff.oneMinus()).mul(film))
          .normalize()
      : normal

  // GGX alpha = perceptual roughness squared. Add the unresolved slope variance
  // to alpha squared, then convert back into Three's perceptual roughness.
  const lost = (visibility: Node<'float'>) => visibility.pow2().oneMinus()
  const variance = lost(facetsVisible)
    .mul(mix(0.006, 0.045, cliff))
    .add(lost(bedsVisible).mul(mix(0.012, 0.078, cliff)))
    .add(lost(gritVisible).mul(0.014))
  const dryRoughness = mix(groundRoughness.add(moisture.mul(0.042)), 0.81, cliff)
  material.roughnessNode = mix(dryRoughness, 0.22, wet)
    .pow(4)
    .add(variance.mul(film.pow2()))
    .clamp()
    .pow(0.25)

  const cavity = cliffStats.z.mul(bedsVisible).mul(cliff)
  const transition = cliff.mul(cliff.oneMinus()).mul(0.19)
  // Terrain has one UV set. Catalog AO textures can request a secondary channel.
  let groundAO: Node<'float'> = float(1)
  if (tiled?.aoNode) {
    groundAO = tiled.aoNode.sub(1).mul(material.aoMapIntensity).add(1)
  } else if (material.aoMap) {
    const ao = texture(material.aoMap)
    ao.uvNode = uv()
    groundAO = ao.r.sub(1).mul(material.aoMapIntensity).add(1)
  }
  material.aoNode = mix(groundAO, 1, cliff).mul(cavity.add(transition).oneMinus())
}
