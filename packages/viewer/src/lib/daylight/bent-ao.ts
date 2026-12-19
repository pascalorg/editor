import {
  type Camera,
  DataTexture,
  RepeatWrapping,
  RGBAFormat,
  type Texture,
  UnsignedByteType,
  Vector2,
} from 'three'
import {
  abs,
  acos,
  cameraFar,
  cameraNear,
  cameraProjectionMatrix,
  cameraProjectionMatrixInverse,
  cameraViewMatrix,
  clamp,
  context,
  cos,
  cross,
  dot,
  Fn,
  float,
  getNormalFromDepth,
  getScreenPositionFromClip,
  getViewPosition,
  If,
  int,
  interleavedGradientNoise,
  isBackgroundDepth,
  Loop,
  mat3,
  max,
  min,
  mix,
  nodeObject,
  normalize,
  normalWorld,
  PI,
  passTexture,
  positionWorld,
  pow,
  projectionDepth,
  rand,
  reference,
  screenCoordinate,
  screenUV,
  select,
  sin,
  smoothstep,
  sqrt,
  texture,
  textureSize,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import {
  Node,
  type NodeBuilder,
  type NodeFrame,
  NodeMaterial,
  NodeUpdateType,
  QuadMesh,
  RendererUtils,
  RenderTarget,
} from 'three/webgpu'
import { packNormalToRGB } from '../tsl-compat'

type N = any

const _rotations = [60, 300, 180, 240, 120, 0]
const _offsets = [0, 0.5, 0.25, 0.75]

function generateMagicSquare(size: number): number[] {
  const noiseSize = Math.floor(size) % 2 === 0 ? Math.floor(size) + 1 : Math.floor(size)
  const noiseSquareSize = noiseSize * noiseSize
  const magicSquare = Array<number>(noiseSquareSize).fill(0)
  let i = Math.floor(noiseSize / 2)
  let j = noiseSize - 1
  for (let num = 1; num <= noiseSquareSize; ) {
    if (i === -1 && j === noiseSize) {
      j = noiseSize - 2
      i = 0
    } else {
      if (j === noiseSize) j = 0
      if (i < 0) i = noiseSize - 1
    }
    if (magicSquare[i * noiseSize + j] !== 0) {
      j -= 2
      i++
      continue
    }
    magicSquare[i * noiseSize + j] = num++
    j++
    i--
  }
  return magicSquare
}

export function createMagicNoiseTexture(size = 4): DataTexture {
  const noiseSize = Math.floor(size) % 2 === 0 ? Math.floor(size) + 1 : Math.floor(size)
  const magicSquare = generateMagicSquare(noiseSize)
  const data = new Uint8Array(magicSquare.length * 4)
  const scale = 1 / magicSquare.length
  for (let idx = 0; idx < magicSquare.length; idx++) {
    const angle = magicSquare[idx]! * scale * Math.PI * 2
    data[idx * 4] = Math.round((Math.cos(angle) * 0.5 + 0.5) * 255)
    data[idx * 4 + 1] = Math.round((Math.sin(angle) * 0.5 + 0.5) * 255)
    data[idx * 4 + 2] = 127
    data[idx * 4 + 3] = 255
  }
  const tex = new DataTexture(data, noiseSize, noiseSize)
  tex.wrapS = RepeatWrapping
  tex.wrapT = RepeatWrapping
  tex.needsUpdate = true
  return tex
}

/**
 * Pure reference evaluator of the closed-form slice integral for a bent normal in slice basis `(T, V)`
 * over unoccluded angles `[hNeg, hPos]` with projected normal angle `angleN` (`hNeg <= 0 <= hPos`).
 */
export function sliceIntegralBentComponents(
  hNeg: number,
  hPos: number,
  angleN: number,
): { bT: number; bV: number } {
  const cg = Math.cos(angleN)
  const sg = Math.sin(angleN)
  const halfF = (ch: number, sh: number, signSg: number) => {
    const s3 = (sh * sh * sh) / 3
    const ch3 = ch * ch * ch
    const sin3Int = (ch3 - 1) / 3 - (ch - 1)
    return {
      bT: cg * s3 + signSg * sg * sin3Int,
      bV: cg * ((1 - ch3) / 3) + signSg * sg * s3,
    }
  }
  const c2 = Math.cos(hPos)
  const s2 = Math.sin(hPos)
  const c1 = Math.cos(-hNeg)
  const s1 = Math.sin(-hNeg)
  const p2 = halfF(c2, s2, 1)
  const p1 = halfF(c1, s1, -1)
  return { bT: p2.bT - p1.bT, bV: p2.bV + p1.bV }
}

/** Shared closed-form integral over one half-slice `[0, h]` given `cos(h)`, `sin(h)`, `cos(g)`, `signG * sin(g)`. */
function bentHalfIntegralTSL(ch: N, sh: N, cg: N, sgSigned: N) {
  const s3 = sh.mul(sh).mul(sh).div(3)
  const ch3 = ch.mul(ch).mul(ch)
  const sin3Int = ch3.sub(1).div(3).sub(ch.sub(1))
  const c3 = float(1).sub(ch3).div(3)
  return {
    bT: cg.mul(s3).add(sgSigned.mul(sin3Int)),
    bV: cg.mul(c3).add(sgSigned.mul(s3)),
  }
}

/**
 * Computes both GTAO scalar visibility (`.a`) and view-space bent normal packed in `.rgb`
 * (`RGBAFormat`, `UnsignedByteType`) from the half-res pre-pass depth & normal textures.
 */
export class BentGTAONode extends Node {
  depthNode: N
  normalNode: N
  radius = uniform(0.24)
  thickness = uniform(0.72)
  scale = uniform(1)
  samples = uniform(9)
  useTemporalFiltering = false
  resolutionScale = 0.5

  private readonly _camera: Camera
  private readonly _aoRenderTarget: RenderTarget
  private readonly _resolution = uniform(new Vector2())
  private readonly _noiseTexture = createMagicNoiseTexture(4)
  private readonly _noiseNode: N
  private readonly _cameraProjectionMatrix: N
  private readonly _cameraProjectionMatrixInverse: N
  private readonly _cameraNear: N
  private readonly _cameraFar: N
  private readonly _temporalDirection = uniform(0)
  private readonly _temporalOffset = uniform(1)
  private readonly _resolutionScale = uniform(0)
  private readonly _material = new NodeMaterial()
  private readonly _quadMesh = new QuadMesh(this._material)
  private readonly _size = new Vector2()
  private _rendererState!: RendererUtils.RendererState
  private _ao: (() => N) | null = null
  private _currentSamples = -1
  private _sharedContext: object | null = null
  private readonly _textureNode: N

  constructor(depthNode: N, normalNode: N, camera: Camera) {
    super('vec4')
    this.depthNode = nodeObject(depthNode)
    this.normalNode = normalNode ? nodeObject(normalNode) : null
    this._camera = camera
    this.updateBeforeType = NodeUpdateType.FRAME
    this._aoRenderTarget = new RenderTarget(1, 1, {
      depthBuffer: false,
      format: RGBAFormat,
      type: UnsignedByteType,
    })
    this._aoRenderTarget.texture.name = 'BentGTAO'
    this._noiseNode = texture(this._noiseTexture)
    this._cameraProjectionMatrix = uniform(camera.projectionMatrix)
    this._cameraProjectionMatrixInverse = uniform(camera.projectionMatrixInverse)
    this._cameraNear = reference('near', 'float', camera)
    this._cameraFar = reference('far', 'float', camera)
    this._material.name = 'BentGTAO'
    this._textureNode = passTexture(this as never, this._aoRenderTarget.texture)
  }

  getTextureNode(): N {
    return this._textureNode
  }

  setSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(this.resolutionScale * width))
    const h = Math.max(1, Math.round(this.resolutionScale * height))
    this._resolutionScale.value = this.resolutionScale
    this._resolution.value.set(w, h)
    this._aoRenderTarget.setSize(w, h)
  }

  override updateBefore(frame: NodeFrame): boolean | undefined {
    const { renderer } = frame
    if (!renderer) return undefined
    this._rendererState = RendererUtils.resetRendererState(renderer as never, this._rendererState)
    if (this.useTemporalFiltering) {
      const frameId = frame.frameId
      this._temporalDirection.value = _rotations[frameId % 6]! / 360
      this._temporalOffset.value = _offsets[frameId % 4]!
    } else {
      this._temporalDirection.value = 0
      this._temporalOffset.value = 1
    }
    if (this.samples.value !== this._currentSamples && this._ao) {
      this._currentSamples = this.samples.value
      this._material.contextNode = this._sharedContext ? context(this._sharedContext) : null
      this._material.fragmentNode = this._ao()
      this._material.needsUpdate = true
    }
    const size = renderer.getDrawingBufferSize(this._size)
    this.setSize(size.width, size.height)
    this._quadMesh.material = this._material
    this._quadMesh.name = 'BentGTAO'
    renderer.setRenderTarget(this._aoRenderTarget)
    this._quadMesh.render(renderer)
    RendererUtils.restoreRendererState(renderer as never, this._rendererState)
    return undefined
  }

  override setup(builder: NodeBuilder): N {
    const uvNode = uv()
    const sampleDepth = (sampleUv: N) =>
      projectionDepth(
        this.depthNode.sample(sampleUv).level(int(0)).r,
        this._cameraNear,
        this._cameraFar,
      )
    const sampleCenterDepth = (sampleUv: N) => {
      const g = (this.depthNode as { gather(): { sample(u: N): N } }).gather().sample(sampleUv)
      const depth =
        builder.renderer.reversedDepthBuffer === true
          ? max(max(g.x, g.y), max(g.z, g.w))
          : min(min(g.x, g.y), min(g.z, g.w))
      return projectionDepth(depth, this._cameraNear, this._cameraFar)
    }
    const sampleNoise = (sampleUv: N) => this._noiseNode.sample(sampleUv).level(int(0))
    const sampleNormal = (sampleUv: N) =>
      this.normalNode !== null
        ? this.normalNode.sample(sampleUv).rgb.normalize()
        : getNormalFromDepth(sampleUv, this.depthNode.value, this._cameraProjectionMatrixInverse)

    const isValidSample = Fn(
      ([sampleUv, centerTexel, size]: [N, N, N]) => {
        const texel = sampleUv.mul(size).floor().toConst()
        return sampleUv.x
          .greaterThan(0)
          .and(sampleUv.x.lessThan(1))
          .and(sampleUv.y.greaterThan(0))
          .and(sampleUv.y.lessThan(1))
          .and(texel.x.notEqual(centerTexel.x).or(texel.y.notEqual(centerTexel.y)))
      },
      { sampleUv: 'vec2', centerTexel: 'vec2', size: 'vec2', return: 'bool' },
    )

    this._ao = Fn(() => {
      const depth = this._resolutionScale
        .lessThan(1)
        .select(sampleCenterDepth(uvNode), sampleDepth(uvNode))
        .toConst()
      const viewNormal = sampleNormal(uvNode).toConst()
      const outAo = float(1).toVar()
      const outBent = vec3(viewNormal).toVar()

      If(isBackgroundDepth(depth).not(), () => {
        const depthSize = vec2(textureSize(this.depthNode, int(0)) as N).toConst()
        const centerTexel = uvNode.mul(depthSize).floor().toConst()
        const viewPosition = getViewPosition(
          uvNode,
          depth,
          this._cameraProjectionMatrixInverse,
        ).toConst()
        const radius = this.radius
        const invRadius = radius.reciprocal().toConst()
        const viewDir =
          this._camera instanceof Object &&
          'isPerspectiveCamera' in this._camera &&
          (this._camera as { isPerspectiveCamera?: boolean }).isPerspectiveCamera === true
            ? normalize(viewPosition.xyz.negate()).toConst()
            : vec3(0, 0, 1).toConst()
        const clipPosition = this._cameraProjectionMatrix.mul(vec4(viewPosition, 1.0)).toConst()
        const noiseResolution = vec2(textureSize(this._noiseNode, int(0)) as N)
        const noiseUv = vec2(uvNode.x, uvNode.y.oneMinus()).mul(
          this._resolution.div(noiseResolution),
        )
        const noiseTexel = sampleNoise(noiseUv)
        const randomVec = noiseTexel.xyz.mul(2.0).sub(1.0)
        const tangent = vec3(randomVec.xy, 0.0).normalize()
        const bitangent = vec3(tangent.y.mul(-1.0), tangent.x, 0.0)
        const kernelMatrix = mat3(tangent, bitangent, vec3(0.0, 0.0, 1.0))

        const samplesCount = this.samples.value
        const directions = samplesCount < 30 ? 3 : 5
        const steps = Math.ceil(samplesCount / directions)
        const invSteps = 1 / steps

        const aoAccum = float(0).toVar()
        const bentAccum = vec3(0).toVar()
        const noiseJitterIdx = this._temporalDirection.mul(0.02)
        const stepJitter = interleavedGradientNoise(screenCoordinate.add(this._temporalOffset)).add(
          rand(uvNode.add(noiseJitterIdx).mul(2).sub(1)),
        )

        Loop({ start: int(0), end: int(directions), type: 'int', condition: '<' }, ({ i }) => {
          const angle = float(i).div(directions).mul(PI).add(this._temporalDirection).toConst()
          const sampleDir = kernelMatrix.mul(vec3(cos(angle), sin(angle), 0)).toConst()
          const clipDirRadius = this._cameraProjectionMatrix
            .mul(vec4(sampleDir, 0.0))
            .mul(radius)
            .toConst()

          const sliceBitangent = normalize(cross(sampleDir, viewDir)).toConst()
          const sliceTangent = cross(sliceBitangent, viewDir).toConst()

          const projNRaw = viewNormal
            .sub(sliceBitangent.mul(dot(viewNormal, sliceBitangent)))
            .toConst()
          const projNLen = projNRaw.length().toConst()
          const projN = projNRaw.div(max(projNLen, float(0.0001))).toConst()

          const nSin = dot(projN, sliceTangent).toConst()
          const nCos = clamp(dot(projN, viewDir), 0, 1).toConst()
          const signNSin = nSin.greaterThanEqual(0).select(float(1), float(-1))
          const angleN = signNSin.mul(acos(nCos)).toConst()

          const tangentToNormalInSlice = cross(projN, sliceBitangent).toConst()
          const cosHorizon = dot(viewDir, tangentToNormalInSlice).toConst()
          const cosHorizons = vec2(cosHorizon, cosHorizon.negate()).toVar()

          Loop(
            { start: int(0), end: int(steps), type: 'int', condition: '<' },
            ({ i: j }: { i: N }) => {
              const t = float(j).add(1.0).add(stepJitter).mul(invSteps).toConst()
              const sampleDist = t.mul(t)
              const clipOffset = clipDirRadius.mul(sampleDist).toConst()

              const sampleScreenX = getScreenPositionFromClip(
                clipPosition.add(clipOffset),
              ).toConst()
              const sampleDepthX = sampleDepth(sampleScreenX).toConst()
              const sampleViewX = getViewPosition(
                sampleScreenX,
                sampleDepthX,
                this._cameraProjectionMatrixInverse,
              ).toConst()
              const viewDeltaX = sampleViewX.sub(viewPosition).toConst()
              const lenX = viewDeltaX.length().toConst()
              const sHX = dot(viewDir, viewDeltaX).div(max(lenX, float(0.0001)))
              const distFacX = min(lenX.mul(invRadius), 1)
              const distFacSqX = distFacX.mul(distFacX)
              If(
                isValidSample(sampleScreenX, centerTexel, depthSize).and(
                  abs(viewDeltaX.z).lessThan(this.thickness),
                ),
                () => {
                  cosHorizons.x.assign(mix(max(cosHorizons.x, sHX), cosHorizons.x, distFacSqX))
                },
              )

              const sampleScreenY = getScreenPositionFromClip(
                clipPosition.sub(clipOffset),
              ).toConst()
              const sampleDepthY = sampleDepth(sampleScreenY).toConst()
              const sampleViewY = getViewPosition(
                sampleScreenY,
                sampleDepthY,
                this._cameraProjectionMatrixInverse,
              ).toConst()
              const viewDeltaY = sampleViewY.sub(viewPosition).toConst()
              const lenY = viewDeltaY.length().toConst()
              const sHY = dot(viewDir, viewDeltaY).div(max(lenY, float(0.0001)))
              const distFacY = min(lenY.mul(invRadius), 1)
              const distFacSqY = distFacY.mul(distFacY)
              If(
                isValidSample(sampleScreenY, centerTexel, depthSize).and(
                  abs(viewDeltaY.z).lessThan(this.thickness),
                ),
                () => {
                  cosHorizons.y.assign(mix(max(cosHorizons.y, sHY), cosHorizons.y, distFacSqY))
                },
              )
            },
          )

          const ch2 = clamp(cosHorizons.y, -1, 1).toConst()
          const ch1 = clamp(cosHorizons.x, -1, 1).toConst()
          const hPos = acos(ch2).toConst()
          const hNeg = acos(ch1).negate().toConst()

          const termPos = cos(hPos.mul(2).sub(angleN)).negate().add(nCos).add(hPos.mul(2).mul(nSin))
          const termNeg = cos(hNeg.mul(2).sub(angleN)).negate().add(nCos).add(hNeg.mul(2).mul(nSin))
          aoAccum.addAssign(projNLen.mul(termPos.add(termNeg).mul(0.25)))

          const sh2 = sqrt(max(float(0), float(1).sub(ch2.mul(ch2)))).toConst()
          const sh1 = sqrt(max(float(0), float(1).sub(ch1.mul(ch1)))).toConst()
          const p2 = bentHalfIntegralTSL(ch2, sh2, nCos, nSin)
          const p1 = bentHalfIntegralTSL(ch1, sh1, nCos, nSin.negate())
          const bT = p2.bT.sub(p1.bT)
          const bV = p2.bV.add(p1.bV)
          bentAccum.addAssign(projNLen.mul(sliceTangent.mul(bT).add(viewDir.mul(bV))))
        })

        aoAccum.assign(clamp(aoAccum.div(directions), 0, 1))
        aoAccum.assign(pow(aoAccum, this.scale))
        outAo.assign(aoAccum)

        const bentLen = bentAccum.length().toConst()
        outBent.assign(bentLen.greaterThan(0.0001).select(bentAccum.div(bentLen), viewNormal))
      })

      return vec4(packNormalToRGB(outBent), outAo)
    })

    const sharedContext =
      (
        builder as unknown as { getSharedContext?: () => object } | undefined
      )?.getSharedContext?.() ?? null
    this._sharedContext = sharedContext
    this._currentSamples = this.samples.value
    this._material.contextNode = sharedContext ? context(sharedContext) : null
    this._material.fragmentNode = this._ao()
    this._material.needsUpdate = true
    return this._textureNode
  }

  override dispose(): void {
    super.dispose()
    this._aoRenderTarget.dispose()
    this._noiseTexture.dispose()
    this._material.dispose()
  }
}

export const SUN_CONTACT_STEPS = 12
export const SUN_CONTACT_MAX_RAY = 0.045
export const SUN_CONTACT_MAX_DIST = 4.5
export const SUN_CONTACT_MIN_NDOTL = 0.05

/**
 * Pure reference evaluator of screen-space contact shadow taper/fade gates (`0..1` blend strength)
 * used to isolate the near-field range (`dist < 4.5 m`, `ndotl > 0.05`).
 */
export function sunContactGateWeight(ndotl: number, viewDist: number): number {
  const smooth = (edge0: number, edge1: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)))
    return t * t * (3 - 2 * t)
  }
  const ndotlFade = smooth(SUN_CONTACT_MIN_NDOTL, 0.16, ndotl)
  const distFade = smooth(SUN_CONTACT_MAX_DIST, 3.0, viewDist)
  return ndotlFade * distFade
}

/**
 * Creates a TSL node evaluating short-range (`0..4.5 cm`) screen-space contact shadows toward
 * the directional sun using the already-rendered half-resolution pre-pass depth texture.
 */
export function createSunContactNode(depthTex: Texture): (toLightWorld: N) => N {
  const depthNode = texture(depthTex)
  return Fn(([toLightWorld]: [N]) => {
    const visibility = float(1).toVar()
    const lightDir = normalize(vec3(toLightWorld)).toConst()
    const ndotl = dot(normalWorld, lightDir).toConst()
    const viewPos = cameraViewMatrix.mul(vec4(positionWorld, 1.0)).xyz.toConst()
    const camDist = viewPos.length().toConst()

    If(ndotl.greaterThan(SUN_CONTACT_MIN_NDOTL).and(camDist.lessThan(SUN_CONTACT_MAX_DIST)), () => {
      const ndotlFade = smoothstep(SUN_CONTACT_MIN_NDOTL, 0.16, ndotl)
      const distFade = smoothstep(SUN_CONTACT_MAX_DIST, 3.0, camDist)
      const weight = ndotlFade.mul(distFade).toConst()
      const lightDirView = normalize(cameraViewMatrix.mul(vec4(lightDir, float(0))).xyz).toConst()
      const jitter = interleavedGradientNoise(screenCoordinate).mul(0.5).add(0.25)
      const selfBias = float(0.0022).add(camDist.mul(0.0012)).toConst()
      const maxOcc = float(0).toVar()

      Loop({ start: int(0), end: int(SUN_CONTACT_STEPS), type: 'int', condition: '<' }, ({ i }) => {
        const t = float(i).add(jitter).div(SUN_CONTACT_STEPS).toConst()
        const rayDist = t.mul(t).mul(SUN_CONTACT_MAX_RAY)
        const rayView = viewPos.add(lightDirView.mul(rayDist)).toConst()
        const rayClip = cameraProjectionMatrix.mul(vec4(rayView, 1.0)).toConst()
        If(rayClip.w.greaterThan(0.0001), () => {
          const rayUv = getScreenPositionFromClip(rayClip).toConst()
          const inScreen = rayUv.x
            .greaterThan(0)
            .and(rayUv.x.lessThan(1))
            .and(rayUv.y.greaterThan(0))
            .and(rayUv.y.lessThan(1))
          If(inScreen, () => {
            const rawDepth = projectionDepth(
              depthNode.sample(rayUv).level(int(0)).r,
              cameraNear,
              cameraFar,
            ).toConst()
            If(isBackgroundDepth(rawDepth).not(), () => {
              const sceneView = getViewPosition(
                rayUv,
                rawDepth,
                cameraProjectionMatrixInverse,
              ).toConst()
              const diff = sceneView.z.sub(rayView.z).toConst()
              const hit = smoothstep(selfBias, selfBias.add(0.006), diff).mul(
                float(1).sub(smoothstep(0.022, SUN_CONTACT_MAX_RAY, diff)),
              )
              maxOcc.assign(max(maxOcc, hit))
            })
          })
        })
      })

      // Damp screenUV self-edge fade near borders and cap attenuation to preserve bounced albedo legibility.
      const borderX = smoothstep(0.0, 0.03, screenUV.x).mul(smoothstep(1.0, 0.97, screenUV.x))
      const borderY = smoothstep(0.0, 0.03, screenUV.y).mul(smoothstep(1.0, 0.97, screenUV.y))
      visibility.assign(float(1).sub(maxOcc.mul(weight).mul(borderX).mul(borderY).mul(0.72)))
    })

    return visibility
  })
}

export function safeNormalizeVec3(v: N, fallback: N): N {
  const lenSq = dot(v, v)
  return select(lenSq.greaterThan(1e-6), v.div(sqrt(max(lenSq, 1e-6))), fallback)
}

export function normalizeSafeBentWorld(bentWorld: N, geometricNormalWorld: N): N {
  const n = safeNormalizeVec3(geometricNormalWorld, vec3(0, 1, 0))
  const b = safeNormalizeVec3(bentWorld, n)
  const hemi = clamp(dot(b, n), 0, 1)
  return safeNormalizeVec3(mix(n, b, hemi.mul(0.85)), n)
}
