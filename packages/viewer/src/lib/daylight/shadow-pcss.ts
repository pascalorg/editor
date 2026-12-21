import {
  cos,
  dot,
  Fn,
  float,
  If,
  interleavedGradientNoise,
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

const makeVogelDisk = (count: number): ReadonlyArray<readonly [number, number]> =>
  Array.from({ length: count }, (_, i) => {
    const r = Math.sqrt((i + 0.5) / count)
    const theta = i * 2.399963
    return [r * Math.cos(theta), r * Math.sin(theta)] as const
  })

const DISK_4 = makeVogelDisk(4)
const DISK_6 = makeVogelDisk(6)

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
    const receiver = fromDepth(shadowCoord.z, near, far).negate().max(near)
    const scale = vec2(px, py)
      .mul(0.5)
      .div(spot ? receiver : 1)
    // For spots, radius scales a 6 cm diffuser; for the sun it scales the angular radius.
    const emitter = size.mul(spot ? 0.06 : 0.00465)
    const penumbra = (gap: Node<'float'>) =>
      scale
        .mul(emitter)
        .mul(gap)
        .div(spot ? receiver.sub(gap).max(near) : 1)
    const searchGap = receiver.sub(near).min(spot ? 2 : 8)
    const searchRadius = penumbra(searchGap).min(vec2(12).div(map))

    const runFilter = () => {
      const angle = interleavedGradientNoise(screenCoordinate).mul(Math.PI * 2)
      const c = cos(angle).toConst()
      const s = sin(angle).toConst()
      const rotate = (tap: readonly [number, number]) =>
        vec2(c.mul(tap[0]).sub(s.mul(tap[1])), s.mul(tap[0]).add(c.mul(tap[1])))

      const out = float(1).toVar()
      If(uShadowMotion.greaterThan(0.5), () => {
        // Motion fast path: skip blocker search and run 4-tap IGN-rotated PCF.
        const fastRadius = penumbra(searchGap.mul(0.25)).mul(map).clamp(1, 4).div(map)
        const sum = float(0).toVar()
        for (const tap of DISK_4) {
          sum.addAssign(
            texture(depthTexture, shadowCoord.xy.add(rotate(tap).mul(fastRadius))).compare(
              shadowCoord.z,
            ),
          )
        }
        out.assign(sum.div(4))
      }).Else(() => {
        // Settled PCSS: 4-tap stratified comparison-only blocker search along the light cone
        // + 6-tap IGN-rotated Vogel/Poisson PCF (10 comparisons/light vs 24).
        const blocked = float(0).toVar()
        for (let i = 0; i < 4; i++) {
          const uv = shadowCoord.xy.add(rotate(DISK_4[i]!).mul(searchRadius))
          const u = (i + 0.5) / 4
          const z = searchGap.mul(u * u).sub(receiver)
          blocked.addAssign(
            texture(depthTexture, uv)
              .compare(toDepth(z, near, far))
              .oneMinus(),
          )
        }
        const uHat = blocked.div(4)
        const radius = penumbra(searchGap.mul(uHat.mul(uHat)))
          .mul(map)
          .clamp(0.5, 12)
          .div(map)
        const sum = float(0).toVar()
        for (const tap of DISK_6) {
          sum.addAssign(
            texture(depthTexture, shadowCoord.xy.add(rotate(tap).mul(radius))).compare(
              shadowCoord.z,
            ),
          )
        }
        out.assign(sum.div(6))
      })
      return out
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
