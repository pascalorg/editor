import { type MeshStandardMaterial, Vector3, Vector4 } from 'three'
import {
  distance,
  Fn,
  float,
  If,
  positionWorld,
  renderGroup,
  smoothstep,
  uint,
  uniform,
  viewportCoordinate,
} from 'three/tsl'
import type { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial, Node } from 'three/webgpu'

export type FadeTier = 'micro' | 'furniture'
type FrameState = {
  cameraPos: readonly [number, number, number]
  microStart: number
  microEnd: number
  furnitureStart: number
  furnitureEnd: number
  enabled: boolean
}

const camera = uniform(new Vector3()).setName('uRingCameraPos').setGroup(renderGroup)
const micro = new Vector4(0, 0, 0, 0)
const furniture = new Vector4(0, 0, 0, 0)

function setBand(band: Vector4, start: number, end: number, enabled: boolean) {
  // A bypassed grid publishes infinite radii. Keep non-finite values off the GPU.
  if (enabled && Number.isFinite(start) && Number.isFinite(end) && end > start) {
    band.set(start, end, 1 / (end - start), 1)
  } else {
    band.set(0, 0, 0, 0)
  }
}

/** Update once before the view is drawn, including sub-0.5 m camera movements.
 * The grid's radii can be passed directly via { cameraPos, ...delta.radii }. */
export function setRingFadeFrameState(state: FrameState): void {
  const pos = state.cameraPos
  camera.value.set(pos[0], pos[1], pos[2])
  setBand(micro, state.microStart, state.microEnd, state.enabled)
  setBand(furniture, state.furnitureStart, state.furnitureEnd, state.enabled)
}

// Recursive 2×2 Bayer ranks [0,2 / 3,1]. Low pixel bits select the high base-4 digit.
function bayerThreshold() {
  const x = uint(viewportCoordinate.x)
  const y = uint(viewportCoordinate.y)
  const xor = x.bitXor(y)
  const low = xor
    .bitAnd(uint(1))
    .mul(uint(2))
    .add(y.bitAnd(uint(1)))
  const high = xor.bitAnd(uint(2)).add(y.shiftRight(uint(1)).bitAnd(uint(1)))
  return float(low.mul(uint(4)).add(high))
    .add(0.5)
    .mul(1 / 16)
}

function buildAlphaTest(band: Vector4): Node<'float'> {
  // Same layout and shader text for both tiers. Only the bound vector differs.
  const params = uniform(band).setName('uRingFadeParams').setGroup(renderGroup)
  return Fn((builder) => {
    const material = builder.material
    if ('isShadowPassMaterial' in material && material.isShadowPassMaterial) return float(-1)
    // r187 discards when diffuse alpha <= cutoff. Negative keeps even the zero
    // alpha texels of an opaque map intact in the near field and during bypass.
    const cutoff = float(-1).toVar()
    If(params.w.greaterThanEqual(0.5), () => {
      const d = distance(positionWorld, camera).toVar()
      If(d.greaterThan(params.x), () => {
        const coverage = smoothstep(0, 1, params.y.sub(d).mul(params.z))
        If(coverage.lessThan(bayerThreshold()), () => {
          cutoff.assign(1)
        })
      })
    })
    return cutoff
  })()
}

const tests = { micro: buildAlphaTest(micro), furniture: buildAlphaTest(furniture) }

export function createRingDitherAlphaTestNode(tier: FadeTier): Node<'float'> {
  return tests[tier]
}

/** Check authored GLB materials before conversion as well as native node materials. */
export function canApplyRingDither(
  material: MeshStandardMaterial | MeshStandardNodeMaterial,
  tier?: FadeTier,
): boolean {
  return !(
    material.transparent ||
    material.opacity !== 1 ||
    !material.depthWrite ||
    material.userData.isOpeningGlass ||
    material.userData.isGlass ||
    material.userData.isWaterReflector ||
    /glass|glazing/i.test(material.name) ||
    ('transmission' in material && material.transmission) ||
    ('transmissionNode' in material && material.transmissionNode) ||
    material.alphaToCoverage ||
    material.alphaHash ||
    material.alphaTest > 0 ||
    ('fragmentNode' in material &&
      (material.fragmentNode || material.opacityNode || material.maskNode)) ||
    ('alphaTestNode' in material &&
      material.alphaTestNode &&
      (!tier || material.alphaTestNode !== tests[tier]))
  )
}

/** Call once before first compilation, only on tier-exclusive opaque materials.
 * Leave authored cutouts, glazing and other owners' alpha graphs untouched. */
export function applyRingDitherToMaterial(
  material: MeshStandardNodeMaterial | MeshPhysicalNodeMaterial,
  tier: FadeTier,
): boolean {
  if ((tier !== 'micro' && tier !== 'furniture') || !canApplyRingDither(material, tier))
    return false
  material.alphaTestNode = tests[tier]
  return true
}
