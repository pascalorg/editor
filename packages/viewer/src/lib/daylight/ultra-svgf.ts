import { useInteractive } from '@pascal-app/core'
import {
  type Camera,
  HalfFloatType,
  LinearFilter,
  Matrix4,
  NearestFilter,
  Vector3,
  Vector4,
} from 'three'
import { screenUV, texture, uniform, velocity, wgslFn } from 'three/tsl'
import {
  type Node,
  type NodeFrame,
  NodeMaterial,
  type PassNode,
  QuadMesh,
  RendererUtils,
  RenderTarget,
  RTTNode,
  type Texture,
} from 'three/webgpu'
import useViewer from '../../store/use-viewer'
import { drawsWhole } from '../deferred-programs'
import { scenePendingWork } from '../perf-pending-work'
import { getShadowSceneRevision } from '../scene-matrices'
import { isCameraCut, projectionChanged } from './frame-history'
import { probePublication } from './probe-publication'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'
import { OWN_SHARE_WGSL, RECEIVER_ROUGHNESS_MAX, SAME_LOBE_WGSL } from './ultra-resolve'
import { rainMotion } from './weather-rain'

const GOLDEN_JITTER = 0.61803398875
/** Finite temporal convergence frames after motion/lighting change, then frozen at rest. */
export const ULTRA_SVGF_CONVERGE_FRAMES = 24
/**
 * What the history of a moving view is worth in the average that follows. Small enough for a
 * reprojection error to fade, large enough to hide the noise of the first still samples.
 */
const MOVING_SAMPLES = 4

export const SVGF_TEMPORAL_WGSL = `
fn svgfTemporal(uv:vec2f, cur:texture_2d<f32>, prev:texture_2d<f32>, prevSampler:sampler,
                vel:texture_2d<f32>, reflection:texture_2d<f32>, resetHistory:f32,
                accumulate:f32) -> vec4f {
  let dims = vec2f(textureDimensions(cur));
  let maxPx = vec2i(dims) - vec2i(1);
  let px = clamp(vec2i(uv * dims), vec2i(0), maxPx);
  let curSample = textureLoad(cur, px, 0);
  if(resetHistory > 0.5) {
    return curSample;
  }

  let fullDims = vec2f(textureDimensions(vel));
  let maxFull = vec2i(fullDims) - vec2i(1);
  let fullPx = clamp(vec2i(((vec2f(px) + 0.5) / dims) * fullDims), vec2i(0), maxFull);
  let refl = textureLoad(reflection, fullPx, 0);
  if(refl.a < 0.0 || refl.a > ${RECEIVER_ROUGHNESS_MAX}) {
    return vec4f(0.0, 0.0, 0.0, curSample.a);
  }

  // r187 VelocityNode writes current minus previous NDC to RG16F. UV +Y points down.
  let v = textureLoad(vel, fullPx, 0).xy * vec2f(0.5, -0.5);
  let prevUV = (vec2f(px) + 0.5) / dims - v;
  if(any(prevUV < vec2f(0.0)) || any(prevUV > vec2f(1.0))) {
    return curSample;
  }

  var hist:vec4f;
  if(all(v == vec2f(0.0))) {
    hist = textureLoad(prev, px, 0);
  } else {
    hist = textureSampleLevel(prev, prevSampler, prevUV, 0.0);
  }
  // Disocclusion rejection on signed view depth (handles ortho near < 0 safely).
  let depthTol = 0.06 + 0.03 * abs(curSample.a);
  let depthDiff = abs(curSample.a - hist.a);
  if(depthDiff > depthTol) {
    return curSample;
  }

  // At rest every sample weighs the same: a running 1/N mean. The clamp below would pull it
  // back towards the noise of the newest sample.
  if(accumulate > 0.0 && all(v == vec2f(0.0))) {
    let mean = mix(hist.rgb, curSample.rgb, accumulate);
    return vec4f(clamp(mean, vec3f(-5.0), vec3f(5.0)), curSample.a);
  }

  // 3x3 same-receiver neighborhood moments for variance clamping (mu +/- 1.55 sigma).
  var m1 = curSample.rgb;
  var m2 = curSample.rgb * curSample.rgb;
  var count = 1.0;
  for(var dy=-1; dy<=1; dy++) {
    for(var dx=-1; dx<=1; dx++) {
      if(dx == 0 && dy == 0) { continue; }
      let np = clamp(px + vec2i(dx, dy), vec2i(0), maxPx);
      let neighbor = clamp(vec2i(((vec2f(np) + 0.5) / dims) * fullDims), vec2i(0), maxFull);
      let rough = textureLoad(reflection, neighbor, 0).a;
      if(rough < 0.0 || rough > ${RECEIVER_ROUGHNESS_MAX}) { continue; }
      let ns = textureLoad(cur, np, 0);
      if(abs(ns.a - curSample.a) < depthTol) {
        m1 += ns.rgb;
        m2 += ns.rgb * ns.rgb;
        count += 1.0;
      }
    }
  }
  let mean = m1 / count;
  let variance = max(vec3f(0.0), m2 / count - mean * mean);
  let sigma = sqrt(variance);
  let clampedHist = clamp(hist.rgb, mean - sigma * 1.55, mean + sigma * 1.55);

  // Motion-adaptive blend: faster response under fast screen velocity, deep accumulation at rest.
  let speedPx = length(v * fullDims);
  let alpha = clamp(mix(0.09, 0.42, smoothstep(0.35, 6.0, speedPx)), 0.09, 0.45);
  let blended = mix(clampedHist, curSample.rgb, alpha);
  return vec4f(clamp(blended, vec3f(-5.0), vec3f(5.0)), curSample.a);
}`

/**
 * The history follows the surface. What a smooth one mirrors slides over it as the eye travels: a
 * thin reflection would melt into the frames before. There the newest sample stands `alone`: 1 while
 * the eye travels, then less from frame to frame. `travel` is the last one of the eye from a frame
 * to the next, in clip space. Its z is 1 under a lens without perspective.
 */
export const SVGF_GLOSSY_WGSL = `
fn svgfGlossy(uv:vec2f, kept:vec4f, cur:texture_2d<f32>, reflection:texture_2d<f32>,
              travel:vec4f, alone:f32) -> vec4f {
  let dims = vec2f(textureDimensions(cur));
  let px = clamp(vec2i(uv * dims), vec2i(0), vec2i(dims) - vec2i(1));
  let fullDims = vec2f(textureDimensions(reflection));
  let fullPx = clamp(vec2i(((vec2f(px) + 0.5) / dims) * fullDims), vec2i(0), vec2i(fullDims) - vec2i(1));
  let rough = textureLoad(reflection, fullPx, 0).a;
  // As far as the image can slide: that of something far away. A view that only turns has none.
  let ndc = (uv * 2.0 - 1.0) * vec2f(1.0, -1.0);
  let w = mix(max(0.05, abs(kept.a)), 1.0, travel.z);
  let slid = length((travel.xy - ndc * travel.w) * dims) * 0.5 / w;
  let own = alone * smoothstep(0.0, 0.5, slid) * (1.0 - smoothstep(0.24, 0.58, rough));
  if(own <= 0.0 || rough < 0.0) { return kept; }
  let newest = clamp(textureLoad(cur, px, 0).rgb, vec3f(-5.0), vec3f(5.0));
  return vec4f(mix(kept.rgb, newest, own), kept.a);
}`

export const SVGF_ATROUS_WGSL = `
fn svgfATrous(uv:vec2f, src:texture_2d<f32>, normal:texture_2d<f32>,
              reflection:texture_2d<f32>) -> vec4f {
  let dims = vec2f(textureDimensions(src));
  let maxPx = vec2i(dims) - vec2i(1);
  let px = clamp(vec2i(uv * dims), vec2i(0), maxPx);
  let center = textureLoad(src, px, 0);

  let fullDims = vec2f(textureDimensions(normal));
  let maxFull = vec2i(fullDims) - vec2i(1);
  let fullPx = clamp(vec2i(((vec2f(px) + 0.5) / dims) * fullDims), vec2i(0), maxFull);
  let centerRefl = textureLoad(reflection, fullPx, 0);
  if(centerRefl.a < 0.0 || centerRefl.a > ${RECEIVER_ROUGHNESS_MAX}) {
    return vec4f(0.0, 0.0, 0.0, center.a);
  }
  let cN = svgfNormal(textureLoad(normal, fullPx, 0).rgb);
  let depthScale = 0.045 + 0.02 * abs(center.a);

  // 3x3 A-Trous step-2 bilateral wavelet kernel (5x5 effective spatial footprint at half-res).
  var sum = center.rgb;
  var wSum = 1.0;
  for(var dy=-1; dy<=1; dy++) {
    for(var dx=-1; dx<=1; dx++) {
      if(dx == 0 && dy == 0) { continue; }
      let np = clamp(px + vec2i(dx * 2, dy * 2), vec2i(0), maxPx);
      let nFull = clamp(vec2i(((vec2f(np) + 0.5) / dims) * fullDims), vec2i(0), maxFull);
      let nRefl = textureLoad(reflection, nFull, 0);
      if(nRefl.a < 0.0 || nRefl.a > ${RECEIVER_ROUGHNESS_MAX}) { continue; }
      let tap = textureLoad(src, np, 0);
      let qN = svgfNormal(textureLoad(normal, nFull, 0).rgb);
      let nd = clamp(dot(cN, qN), 0.0, 1.0);
      let wN = nd * nd * nd * nd;
      let dz = (center.a - tap.a) / depthScale;
      let wZ = exp(-dz * dz);
      let kW = select(0.25, 0.5, dx == 0 || dy == 0);
      let w = kW * wN * wZ * sameLobe(qN - cN, centerRefl.a);
      sum += ownShare(tap.rgb, nRefl.rgb, centerRefl.rgb) * w;
      wSum += w;
    }
  }
  return vec4f(sum / wSum, center.a);
}

fn svgfNormal(packed:vec3f) -> vec3f {
  let n = packed * 2.0 - 1.0;
  return n * inverseSqrt(max(1e-8, dot(n,n)));
}

${OWN_SHARE_WGSL}

${SAME_LOBE_WGSL}`

/** Travel of the eye since it stood at `before`, as `svgfGlossy` reads it. */
export function travelOf(target: Vector4, before: Matrix4, camera: Camera, lens: Matrix4) {
  const [now, then] = [camera.matrixWorld.elements, before.elements]
  target.set(now[12]! - then[12]!, now[13]! - then[13]!, now[14]! - then[14]!, 0)
  target.applyMatrix4(camera.matrixWorldInverse).applyMatrix4(lens)
  target.z = lens.elements[15]!
  return target
}

class ATrousTarget extends RTTNode {
  constructor(
    node: Node,
    private readonly pass: PassNode,
    /** Returns whether there is a new image to filter. */
    private readonly accumulate: (frame: NodeFrame) => boolean,
    /** Starts the average over: the image lacks a pass whose program is on its way. */
    private readonly restart: () => void,
  ) {
    super(node, 1, 1, { depthBuffer: false, type: HalfFloatType })
    this.name = 'Ultra_SVGF_ATrous'
  }

  override updateBefore(frame: NodeFrame): undefined {
    // Its own draws may leave surfaces out while a scene loads, and the average goes on.
    frame.updateBeforeNode(this.pass)
    if (!drawsWhole(() => this.filter(frame))) this.restart()
  }

  private filter(frame: NodeFrame) {
    if (!this.accumulate(frame)) return
    const { width, height } = this.pass.getTexture('depth')
    const w = Math.max(1, Math.ceil(width / 2))
    const h = Math.max(1, Math.ceil(height / 2))
    if (this.renderTarget?.width !== w || this.renderTarget.height !== h) this.setSize(w, h)
    super.updateBefore(frame)
  }
}

/**
 * SVGF-lite half-resolution temporal accumulator + 1-pass edge-stopping A-Trous denoiser:
 * - Reprojects using the existing beauty MRT `velocity` (stays strictly within 28 B/px).
 * - Immediately resets history on camera cuts, resizes, lighting/emissive toggles, room probes and sky changes
 *   so frame `f1` of any lamp toggle consumes the new radiance cleanly with zero ghosting.
 * - Averages 24 jittered samples with equal weights once the view and the scene are still, then
 *   keeps that image: no trace, no accumulation and no filter pass until something changes.
 */
export function createSvgfDenoiser(
  pass: PassNode,
  rawTrace: RTTNode,
  frameJitter = uniform(0),
  volume?: { readonly revision: number; readonly lampRevision: number; ready: Node },
) {
  const velocityNode = pass.getTextureNode('velocity')
  const normalNode = pass.getTextureNode('normal')
  const reflectionNode = pass.getTextureNode('reflection')

  const makeHistoryRt = (name: string) => {
    const rt = new RenderTarget(2, 2, {
      depthBuffer: false,
      type: HalfFloatType,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
    })
    rt.texture.name = name
    rt.texture.generateMipmaps = false
    return rt
  }

  const histA = makeHistoryRt('Ultra_SVGF_HistA')
  const histB = makeHistoryRt('Ultra_SVGF_HistB')
  let readRt = histA
  let writeRt = histB

  const prevTexNode = texture(readRt.texture)
  const curAccumTexNode = texture(writeRt.texture)
  const resetHistory = uniform(1)
  const accumulate = uniform(0)
  const travel = uniform(new Vector4())
  const alone = uniform(0)

  const temporalFn = wgslFn(SVGF_TEMPORAL_WGSL)
  const glossyFn = wgslFn(SVGF_GLOSSY_WGSL)
  const temporalMat = new NodeMaterial()
  temporalMat.name = 'Ultra_SVGF_TemporalMat'
  temporalMat.depthTest = false
  temporalMat.depthWrite = false
  temporalMat.fragmentNode = glossyFn({
    uv: screenUV,
    kept: temporalFn({
      uv: screenUV,
      cur: rawTrace,
      prev: prevTexNode,
      prevSampler: prevTexNode,
      vel: velocityNode,
      reflection: reflectionNode,
      resetHistory,
      accumulate,
    }),
    cur: rawTrace,
    reflection: reflectionNode,
    travel,
    alone,
  })
  const quad = new QuadMesh(temporalMat)

  let lastW = 0
  let lastH = 0
  let lastLightingRev = -1
  let lastSkyVer = -1
  let lastVolume = -1
  let hasHistory = false
  let convergeRemaining = ULTRA_SVGF_CONVERGE_FRAMES
  let samples = 0
  /** Samples in the history of a smooth surface, over which no reflection slid. */
  let steady = 0
  let jitterStep = 0
  let lastInputs: unknown[] = []
  let lastProbes: unknown[] = []
  let disposed = false
  const rendererState = {} as RendererUtils.RendererState
  const prevWorld = new Matrix4()
  const eye = new Vector3()
  const lastEye = new Vector3()
  const prevProj = new Matrix4()
  let hasPrevCam = false

  /** What can change the image while the camera is still, without invalidating the history. */
  const sceneInputs = () => [
    useInteractive.getState(),
    useViewer.getState().geometryRevision,
    getShadowSceneRevision(pass.scene),
    daylightRooms.dataVersion,
    daylightRooms.gi.blend.value,
    volume?.lampRevision,
    // The eye adapts for longer than the average lasts, and lamps are drawn relative to it. In
    // steps of 0.2 %, so that the end of the ease does not keep the trace awake.
    Math.round(Math.log(daylightUniforms.emitterExpInv.value) * 500),
    Math.round(Number(daylightUniforms.cameraOutside.value) * 200),
    // A wet floor turns into a mirror under a trace that found nothing to reflect in it.
    ...rainMotion(),
  ]

  const runTemporalStep = (frame: NodeFrame) => {
    if (disposed || !frame.renderer) return false
    frame.updateBeforeNode(pass)
    // Publish the current snapshot, door and clip changes before deciding whether to reuse history.
    if (volume) frame.updateBeforeNode(volume.ready)
    const revision = volume?.revision ?? 0

    const { width, height } = pass.getTexture('depth')
    const w = Math.max(1, Math.ceil(width / 2))
    const h = Math.max(1, Math.ceil(height / 2))
    const resized = width !== lastW || height !== lastH
    if (resized) {
      lastW = width
      lastH = height
      histA.setSize(w, h)
      histB.setSize(w, h)
    }

    const cam = pass.camera
    const lightingChanged = lastLightingRev !== daylightRooms.lightingRevision
    const skyChanged = lastSkyVer !== daylightRooms.skyVersion
    const cut = hasPrevCam && isCameraCut(prevWorld, cam.matrixWorld)
    // TRAA jitter alters the render projection even at rest.
    const lens = velocity.projectionMatrix ?? cam.projectionMatrix
    const lensChanged = hasPrevCam && projectionChanged(prevProj, lens)
    const probes = probePublication(frame.renderer)
    const probesChanged = probes.some((value, i) => value !== lastProbes[i])
    const moved = !hasPrevCam || !prevWorld.equals(cam.matrixWorld)

    const mustReset =
      !hasHistory ||
      resized ||
      lightingChanged ||
      skyChanged ||
      cut ||
      lensChanged ||
      probesChanged ||
      lastVolume !== revision
    resetHistory.value = mustReset ? 1 : 0

    const inputs = sceneInputs()
    const disturbed =
      moved ||
      // Late textures and models arrive without any revision of their own.
      scenePendingWork.size > 0 ||
      inputs.some((value, i) => value !== lastInputs[i])
    lastInputs = inputs
    if (mustReset || disturbed) convergeRemaining = ULTRA_SVGF_CONVERGE_FRAMES
    if (convergeRemaining === 0) return false
    convergeRemaining--
    if (mustReset) samples = jitterStep = 0
    samples++
    if (disturbed) samples = Math.min(samples, MOVING_SAMPLES)
    accumulate.value = disturbed ? 0 : 1 / samples
    eye.setFromMatrixPosition(cam.matrixWorld)
    if (hasPrevCam && !eye.equals(lastEye.setFromMatrixPosition(prevWorld))) {
      travelOf(travel.value, prevWorld, cam, lens)
      alone.value = steady = 1
    } else {
      // Give each sample of a still view the same weight there too: 1 / steady, not 1 / samples.
      steady = Math.min(steady + 1, samples)
      alone.value =
        disturbed || steady === samples ? 0 : (samples - steady) / (steady * (samples - 1))
    }
    jitterStep++
    frameJitter.value = (jitterStep * GOLDEN_JITTER) % 1

    // Set this frame's phase before tracing, including the first frame after a reset.
    frame.updateBeforeNode(rawTrace)

    // Bind previous read target, render temporal accumulation into write target.
    prevTexNode.value = readRt.texture as Texture
    const renderer = frame.renderer
    RendererUtils.resetRendererState(renderer, rendererState)
    try {
      renderer.setRenderTarget(writeRt)
      quad.render(renderer)
    } finally {
      RendererUtils.restoreRendererState(renderer, rendererState)
    }

    // Expose freshly written accumulated texture to A-Trous pass, then swap for next frame.
    curAccumTexNode.value = writeRt.texture as Texture
    const tmp = readRt
    readRt = writeRt
    writeRt = tmp

    prevWorld.copy(cam.matrixWorld)
    prevProj.copy(lens)
    hasPrevCam = true
    hasHistory = true
    lastLightingRev = daylightRooms.lightingRevision
    lastSkyVer = daylightRooms.skyVersion
    lastVolume = revision
    lastProbes = probes
    return true
  }

  const aTrousFn = wgslFn(SVGF_ATROUS_WGSL)
  const filtered = new ATrousTarget(
    aTrousFn({
      uv: screenUV,
      src: curAccumTexNode,
      normal: normalNode,
      reflection: reflectionNode,
    }),
    pass,
    runTemporalStep,
    () => {
      hasHistory = false
    },
  )
  filtered.renderTarget!.texture.minFilter = NearestFilter
  filtered.renderTarget!.texture.magFilter = NearestFilter

  return {
    output: filtered,
    resetHistory,
    accumulate,
    travel,
    alone,
    frameJitter,
    dispose() {
      if (disposed) return
      disposed = true
      filtered.dispose()
      temporalMat.dispose()
      histA.dispose()
      histB.dispose()
      resetHistory.dispose()
      accumulate.dispose()
      travel.dispose()
      alone.dispose()
      frameJitter.dispose()
    },
  }
}
