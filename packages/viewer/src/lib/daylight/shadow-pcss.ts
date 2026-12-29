import {
  cos,
  dot,
  Fn,
  float,
  If,
  int,
  interleavedGradientNoise,
  Loop,
  logarithmicDepthToViewZ,
  normalWorld,
  orthographicDepthToViewZ,
  perspectiveDepthToViewZ,
  positionWorld,
  reference,
  renderGroup,
  screenCoordinate,
  sin,
  texture,
  uniform,
  VSMShadowFilter,
  vec2,
  vec4,
  viewZToLogarithmicDepth,
  viewZToOrthographicDepth,
  viewZToPerspectiveDepth,
  viewZToReversedOrthographicDepth,
  viewZToReversedPerspectiveDepth,
} from 'three/tsl'
import type {
  DepthTexture,
  DirectionalLightShadow,
  Node,
  NodeBuilder,
  OrthographicCamera,
  PerspectiveCamera,
  SpotLightShadow,
} from 'three/webgpu'

/**
 * Shared motion-adaptation uniform (`0` settled PCSS, `1` active orbit/drag fast PCF).
 * Driven from `useFrame` so interactive motion avoids shader recompiles.
 */
export const uShadowMotion = uniform(0)

export function setShadowMotionFactor(motion: number): void {
  uShadowMotion.value = Number.isFinite(motion) ? Math.min(1, Math.max(0, motion)) : 0
}

/**
 * Bounded Eevee-style temporal jitter phase (`0` at rest, advancing over a finite 10-frame burst
 * after camera/sun/edit motion so TRAA/SVGF integrates 48-60 effective PCF taps with zero idle churn).
 */
export const uShadowJitterPhase = uniform(0)

export function setShadowJitterPhase(phase: number): void {
  uShadowJitterPhase.value = Number.isFinite(phase) ? phase - Math.floor(phase) : 0
}

/** One shadow texel at the receiver, in world units. The receiving depth is bounded by the shadow frustum. */
export function shadowNormalBias(
  camera: OrthographicCamera | PerspectiveCamera,
  width: number,
  height: number,
  receiverDistance = 1,
  limit = 0.08,
) {
  const projection = camera.projectionMatrix.elements
  const diameter =
    'isPerspectiveCamera' in camera
      ? 2 * Math.min(camera.far, Math.max(camera.near, receiverDistance))
      : 2
  return Math.min(
    limit,
    Math.max(diameter / (projection[0]! * width), diameter / (projection[5]! * height)),
  )
}

type FilterInputs = {
  depthTexture: DepthTexture
  shadowCoord: Node<'vec3'>
  shadow: SpotLightShadow | DirectionalLightShadow
}

/** Golden angle of the Vogel disk (`r = sqrt((i + 0.5) / n)`, `theta = i * GOLDEN_ANGLE`). */
const GOLDEN_ANGLE = 2.399963
const FAST_TAPS = 4
const BLOCKER_TAPS = 4
const SETTLED_TAPS = 6

/** A comparison-only blocker search works with both WGSL depth textures and GLSL shadow samplers. */
export function contactShadowFilter(inputs: FilterInputs) {
  const { depthTexture, shadowCoord, shadow } = inputs
  const spot = 'isSpotLightShadow' in shadow
  const applySunContact = (vis: Node<'float'>, builder: NodeBuilder): Node<'float'> => {
    if (spot || 'isPointLightShadow' in shadow) return vis
    const sunToLight = (
      reference('camera.matrixWorld', 'mat4', shadow).setGroup(renderGroup) as any
    ).mul(vec4(0, 0, 1, 0)).xyz
    const contact = (
      builder.context as
        | {
            getSunContact?: (toLightWorld: Node<'vec3'>, b: unknown) => Node<'float'> | null
          }
        | undefined
    )?.getSunContact?.(sunToLight, builder)
    return contact ? vis.mul(contact) : vis
  }
  // VSM supplies a blurred moments texture in place of a comparison depth texture.
  if (!depthTexture.isDepthTexture) {
    return Fn((builder) =>
      applySunContact(
        (VSMShadowFilter as unknown as (args: FilterInputs) => Node<'float'>)(inputs),
        builder,
      ),
    )()
  }
  const filter = Fn((builder) => {
    const reversed = builder.renderer.reversedDepthBuffer
    const log = spot && builder.renderer.logarithmicDepthBuffer
    const fromDepth = log
      ? logarithmicDepthToViewZ
      : spot
        ? perspectiveDepthToViewZ
        : orthographicDepthToViewZ
    const toDepth = log
      ? viewZToLogarithmicDepth
      : spot
        ? reversed
          ? viewZToReversedPerspectiveDepth
          : viewZToPerspectiveDepth
        : reversed
          ? viewZToReversedOrthographicDepth
          : viewZToOrthographicDepth
    const near = reference('camera.near', 'float', shadow).setGroup(renderGroup)
    const far = reference('camera.far', 'float', shadow).setGroup(renderGroup)
    const px = reference('camera.projectionMatrix.elements.0', 'float', shadow).setGroup(
      renderGroup,
    )
    const py = reference('camera.projectionMatrix.elements.5', 'float', shadow).setGroup(
      renderGroup,
    )
    const map = reference('mapSize', 'vec2', shadow).setGroup(renderGroup)
    const size = reference('radius', 'float', shadow).setGroup(renderGroup)
    // Three only stops at a depth of 1. Reversed, ground behind the far plane goes below 0 instead,
    // and compares as shaded with the empty map: it is lit unless a caster stands before it.
    const depth = (reversed ? shadowCoord.z.max(0) : shadowCoord.z).toConst()

    // Taps run in shader loops (not JS-unrolled): every light emits ONE blocker-search tap site
    // and ONE PCF tap site instead of 14 unrolled `textureSampleCompare` blocks, which cut the
    // sun + 3 spot fragment WGSL by tens of KB with the same IGN-rotated Vogel taps.
    const runFilter = () => {
      // Constants are declared once at the top of the light's scope, so neither branch nor
      // loop body re-emits the receiver depth / penumbra cone math.
      const receiver = fromDepth(depth, near, far).negate().max(near).toConst()
      const halfProj = vec2(px, py).mul(0.5)
      // For spots, radius scales a 6 cm diffuser; for the sun it scales the angular radius.
      const cone = (spot ? halfProj.div(receiver) : halfProj)
        .mul(size.mul(spot ? 0.06 : 0.00465))
        .toConst()
      const penumbra = (gap: Node<'float'>) =>
        spot ? cone.mul(gap).div(receiver.sub(gap).max(near)) : cone.mul(gap)
      const searchGap = receiver
        .sub(near)
        .min(spot ? 2 : 8)
        .toConst()
      const angle = interleavedGradientNoise(screenCoordinate)
        .add(uShadowJitterPhase)
        .mul(Math.PI * 2)
        .toConst()
      // Equals rotating the static disk tap `r·(cos θi, sin θi)` by the per-pixel IGN angle.
      const vogelTap = (i: Node<'float'>, count: Node<'float'> | number) => {
        const theta = i.mul(GOLDEN_ANGLE).add(angle)
        return vec2(cos(theta), sin(theta)).mul(i.add(0.5).div(count).sqrt())
      }

      const radius = vec2(0).toVar()
      const taps = float(FAST_TAPS).toVar()
      If(uShadowMotion.greaterThan(0.5), () => {
        // Motion fast path: skip blocker search and run 4-tap IGN-rotated PCF.
        radius.assign(penumbra(searchGap.mul(0.25)).mul(map).clamp(1, 4).div(map))
      }).Else(() => {
        // Settled PCSS: 4-tap stratified comparison-only blocker search along the light cone
        // + 6-tap IGN-rotated Vogel/Poisson PCF (10 comparisons/light vs 24).
        const searchRadius = penumbra(searchGap).min(vec2(12).div(map)).toConst()
        const blocked = float(0).toVar()
        Loop(BLOCKER_TAPS, ({ i }: { i: Node<'int'> }) => {
          const fi = float(i)
          const u = fi.add(0.5).div(BLOCKER_TAPS)
          const z = searchGap.mul(u.mul(u)).sub(receiver)
          const uv = shadowCoord.xy.add(vogelTap(fi, BLOCKER_TAPS).mul(searchRadius))
          blocked.addAssign(
            texture(depthTexture, uv)
              .compare(toDepth(z, near, far))
              .oneMinus(),
          )
        })
        const uHat = blocked.div(BLOCKER_TAPS)
        radius.assign(
          penumbra(searchGap.mul(uHat.mul(uHat)))
            .mul(map)
            .clamp(0.5, 12)
            .div(map),
        )
        taps.assign(SETTLED_TAPS)
      })
      const sum = float(0).toVar()
      Loop(
        { start: int(0), end: int(taps), type: 'int', condition: '<' },
        ({ i }: { i: Node<'int'> }) => {
          const uv = shadowCoord.xy.add(vogelTap(float(i), taps).mul(radius))
          sum.addAssign(texture(depthTexture, uv).compare(depth))
        },
      )
      return sum.div(taps)
    }

    // Skip all shadow-map comparisons on surfaces facing away from the light (where direct
    // irradiance is already zero in PhysicalLightingModel). Preserve full evaluation if a
    // material overrides clearcoat normal independently of `normalView`.
    const mat = builder.material as
      | (typeof builder.material & {
          clearcoat?: number
          clearcoatNode?: unknown
          clearcoatMap?: unknown
          normalMap?: unknown
          bumpMap?: unknown
          normalNode?: unknown
          clearcoatNormalMap?: unknown
          clearcoatNormalNode?: unknown
        })
      | null
      | undefined
    const hasIndependentClearcoatNormal = Boolean(
      ((mat?.clearcoat ?? 0) > 0 || mat?.clearcoatNode || mat?.clearcoatMap) &&
        (mat?.clearcoatNormalMap ||
          mat?.clearcoatNormalNode ||
          mat?.normalMap ||
          mat?.bumpMap ||
          mat?.normalNode),
    )
    if (
      hasIndependentClearcoatNormal ||
      (typeof navigator !== 'undefined' && /Firefox|Deno/i.test(navigator.userAgent))
    ) {
      return applySunContact(runFilter(), builder)
    }

    const shadowCameraWorld = reference('camera.matrixWorld', 'mat4', shadow).setGroup(renderGroup)
    const toLight = spot
      ? (shadowCameraWorld as any)
          .mul(vec4(0, 0, 0, 1))
          .xyz.sub(positionWorld)
          .normalize()
      : (shadowCameraWorld as any).mul(vec4(0, 0, 1, 0)).xyz
    const visibility = float(0).toVar()
    If(dot(normalWorld, toLight).greaterThan(-0.001), () => {
      visibility.assign(applySunContact(runFilter(), builder))
    })
    return visibility
  })
  if (!('isSpotLightShadow' in shadow)) return filter()
  return Fn(() => {
    const visibility = float(1).toVar()
    // Idle pool slots still participate in the LightsNode but need no texture samples.
    If(reference('intensity', 'float', shadow).setGroup(renderGroup).greaterThan(0), () => {
      visibility.assign(filter())
    })
    return visibility
  })()
}
