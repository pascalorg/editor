// Browser entry for the opt-in Metal/WebGPU numerical tests in ultra-v3.test.ts.
import {
  Data3DTexture,
  DataTexture,
  DataUtils,
  FloatType,
  HalfFloatType,
  LinearFilter,
  Matrix4,
  NoToneMapping,
  PerspectiveCamera,
  RGBAFormat,
  RGFormat,
  Scene,
  SRGBColorSpace,
} from 'three'
import {
  float,
  ivec2,
  neutralToneMapping,
  renderOutput,
  screenUV,
  texture,
  texture3D,
  uniform,
  vec2,
  vec4,
  wgslFn,
} from 'three/tsl'
import {
  type Node,
  NodeFrame,
  NodeMaterial,
  PassNode,
  QuadMesh,
  RenderTarget,
  WebGPURenderer,
} from 'three/webgpu'
import { contactReflectionWgsl, createHiZPyramid } from '../ultra-hiz'
import { getSharedLtcTextures, ULTRA_LTC_PORTAL_WGSL } from '../ultra-ltc'
import { DIRECT_SUN_GGX_WGSL } from '../ultra-sdf-kernels'
import { SVGF_ATROUS_WGSL, SVGF_TEMPORAL_WGSL } from '../ultra-svgf'

function fixture(w: number, h: number, pixel: (x: number, y: number) => number[], rg = false) {
  const values = Array.from({ length: w * h }, (_, i) => pixel(i % w, Math.floor(i / w))).flat()
  const t = new DataTexture(
    Uint16Array.from(values, DataUtils.toHalfFloat),
    w,
    h,
    rg ? RGFormat : RGBAFormat,
    HalfFloatType,
  )
  t.minFilter = t.magFilter = LinearFilter
  t.needsUpdate = true
  return texture(t)
}

export async function measure() {
  const renderer = new WebGPURenderer()
  await renderer.init()
  const device = renderer.backend.device
  if (!device || device.adapterInfo.isFallbackAdapter) throw new Error('Hardware WebGPU required')
  const errors: string[] = []
  device.addEventListener('uncapturederror', (e) => errors.push(e.error.message))
  device.pushErrorScope('validation')
  async function render(node: Node, width = 1) {
    const target = new RenderTarget(width, 1, { type: FloatType, depthBuffer: false })
    const material = new NodeMaterial()
    material.fragmentNode = node
    material.depthTest = material.depthWrite = false
    renderer.setRenderTarget(target)
    new QuadMesh(material).render(renderer)
    renderer.setRenderTarget(null)
    const result = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, 1)
    target.dispose()
    material.dispose()
    return Array.from(result)
  }
  const witness = await render(vec4(1, -2, 0.125, 9))
  const levels = [0, 0.005, 0.03, 0.04, 0.05, 0.18, 0.65, 1.2, 1.5, 2.2, 3]
  const data = new DataTexture(
    Float32Array.from(levels.flatMap((x) => [x, x, x, 1])),
    levels.length,
    1,
    RGBAFormat,
    FloatType,
  )
  data.needsUpdate = true
  const rgb = texture(data).load(ivec2(screenUV.mul(vec2(levels.length, 1)))).rgb
  const neutral = await render(
    renderOutput(vec4(neutralToneMapping(rgb, float(1)), 1), NoToneMapping, SRGBColorSpace),
    levels.length,
  )
  const ggx = await render(
    wgslFn(`
fn sampleGgx() -> vec4f {
  let N = vec3f(0.0,0.0,1.0);
  let grazing = vec3f(1.0,0.0,0.0);
  return vec4f(directSunGgx(N,N,N,0.5,0.04),
    directSunGgx(N,vec3f(0.8,0.0,0.6),vec3f(0.0,0.6,0.8),0.4,0.36),
    directSunGgx(N,grazing,N,0.5,0.04),
    directSunGgx(N,grazing,-grazing,0.045,0.04));
}
${DIRECT_SUN_GGX_WGSL}`)({}),
  )

  const { ltc1Node, ltc2Node } = getSharedLtcTextures()
  const volume = new Data3DTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, 1)
  volume.format = RGBAFormat
  volume.minFilter = volume.magFilter = LinearFilter
  volume.needsUpdate = true
  const cache = texture3D(volume)
  const portals = fixture(
    3,
    1,
    (x) =>
      [
        [-1.5, 0, 1, 1],
        [0, 0, -1, 1],
        [2, 4, 1, 0.5],
      ][x]!,
  )
  const ltc = await render(
    wgslFn(`
fn sampleLtc(portals:texture_2d<f32>, a:texture_2d<f32>, b:texture_2d<f32>,
             lut:sampler, cache:texture_3d<f32>, linear:sampler) -> vec4f {
  let V = vec3f(sqrt(56.0)/9.0,0.0,5.0/9.0);
  let N = vec3f(0.0,0.0,1.0);
  return evaluatePortalSpecularLtc(vec3f(0.0),N,V,reflect(-V,N),1.0/3.0,0.04,vec3f(4.0,2.0,1.0),1.0,
    portals,1,a,b,lut,cache,linear);
}
fn portalVisibility(p:vec3f, h:vec3f, n:vec3f, c:texture_3d<f32>, s:sampler) -> f32 {return 1.0;}
${ULTRA_LTC_PORTAL_WGSL.split('fn portalVisibility')[0]}`)({
      portals,
      a: ltc1Node,
      b: ltc2Node,
      lut: ltc1Node,
      cache,
      linear: cache,
    }),
  )
  const rect = await render(
    wgslFn(`
fn sampleRect() -> vec4f {
  let N = vec3f(0,0,1);
  let P = vec3f(0);
  let m = mat3x3f(vec3f(1,0,0),vec3f(0,1,0),N);
  let a = vec3f(1,-1,1); let b = vec3f(-1,-1,1);
  let c = vec3f(-1,1,1); let d = vec3f(1,1,1);
  return vec4f(ltcEvaluateRect(N,N,P,m,a,b,c,d), ltcEvaluateRect(N,N,P,m,d,c,b,a),
               ltcUv(N,N,0.0));
}
${ULTRA_LTC_PORTAL_WGSL.split('fn evaluatePortalSpecularLtc')[0]}`)({}),
  )

  const cur = fixture(4, 4, (x, y) => [x + y - 2, 0, 1, -2])
  const prev = fixture(4, 4, (x, y) => [x + y * 0.25, 1, 1, -2])
  const reflection = fixture(8, 8, () => [0, 0, 0, 0.4])
  const temporal = wgslFn(SVGF_TEMPORAL_WGSL)
  const reproject = (x: number, y: number, resetHistory = 0, accumulate = 0) =>
    render(
      temporal({
        uv: vec2(0.375, 0.375),
        cur,
        prev,
        prevSampler: prev,
        vel: fixture(8, 8, () => [x, y], true),
        reflection,
        resetHistory,
        accumulate,
      }),
    )
  const motion = await reproject(0.5, 0.5)
  const rest = await reproject(0, 0)
  const reset = await reproject(0, 0, 1)
  const outside = await reproject(1, 0)
  const filter = await render(
    wgslFn(SVGF_ATROUS_WGSL)({
      uv: vec2(0.5, 0.5),
      src: fixture(5, 5, (x, y) => (x === 0 ? [5, 5, 5, 60000] : [0.25, -0.5, 1, -60000])),
      normal: fixture(10, 10, (x) => (x === 3 ? [0.5, 0.5, 0.5, 1] : [0.5, 0.5, 1, 1])),
      reflection: fixture(10, 10, () => [0, 0, 0, 0.25]),
    }),
  )

  async function trace(reversed: boolean) {
    const pass = new PassNode('color', new Scene(), new PerspectiveCamera())
    pass.setSize(17, 9)
    const depth = texture(pass.getTexture('depth'))
    const mat = new NodeMaterial()
    // Single pixel beside an odd tile boundary, plus the very last texel.
    mat.depthNode = wgslFn(`
fn pattern(uv:vec2f) -> f32 {
  let px = vec2i(uv*vec2f(17,9));
  if(all(px == vec2i(7,3))) { return ${reversed ? '0.52' : '0.48'}; }
  if(all(px == vec2i(16,8))) { return ${reversed ? '0.75' : '0.25'}; }
  return ${reversed ? '0.0' : '1.0'};
}`)({ uv: screenUV })
    mat.fragmentNode = vec4(1)
    mat.depthTest = true
    renderer.setRenderTarget(pass.renderTarget)
    new QuadMesh(mat).render(renderer)
    renderer.setRenderTarget(null)
    const hiz = createHiZPyramid(pass, reversed)
    const frame = new NodeFrame()
    frame.frameId = 1
    frame.renderer = renderer
    frame.updateBeforeNode = () => {} // already rendered the fixture
    hiz.build(frame)
    const matrix = uniform(
      new Matrix4().makeScale(1, 1, reversed ? 1 : -1).setPosition(0, 0, reversed ? 1 : 0),
    )
    const sample = wgslFn(`
fn sampleTrace(z:f32,m:mat4x4f,d:texture_depth_2d,h0:texture_2d<f32>,h1:texture_2d<f32>,
               h2:texture_2d<f32>,n:texture_2d<f32>,b:texture_2d<f32>) -> vec4f {
  let p = vec3f(-0.88,2.0/9.0,z);
  let r = hizContactReflection(p,vec3f(1,0,0),m,m,d,h0,h1,h2,1.0,n,b,0.0);
  return vec4f(r.r, r.a, textureLoad(h2,vec2i(2,1),0).r, textureLoad(h2,vec2i(0,0),0).r);
}
${contactReflectionWgsl(reversed)}`)
    const inputs = {
      m: matrix,
      d: depth,
      h0: hiz.hiz0,
      h1: hiz.hiz1,
      h2: hiz.hiz2,
      n: fixture(17, 9, () => [0, 0.5, 0.5, 1]),
      b: fixture(17, 9, () => [0.75, 0.25, 0.5, 1]),
    }
    const hit = await render(sample({ ...inputs, z: -0.5 }))
    const miss = await render(sample({ ...inputs, z: -0.8 }))
    hiz.dispose()
    pass.dispose()
    mat.dispose()
    return { hit, miss }
  }
  const standard = await trace(false)
  const reversed = await trace(true)
  const validation = await device.popErrorScope()
  if (validation) errors.push(validation.message)
  renderer.dispose()
  return {
    vendor: device.adapterInfo.vendor,
    errors,
    witness,
    levels,
    neutral,
    ggx,
    ltc,
    rect,
    motion,
    rest,
    reset,
    outside,
    filter,
    standard,
    reversed,
  }
}

Object.assign(window, { measure })
