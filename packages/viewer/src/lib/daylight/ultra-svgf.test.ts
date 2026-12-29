import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Box3, PerspectiveCamera, Scene, Vector3 } from 'three'
import { mrt, output, vec4, velocity } from 'three/tsl'
import {
  NodeFrame,
  type NodeMaterial,
  PassNode,
  type QuadMesh,
  RTTNode,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import useViewer from '../../store/use-viewer'
import { countSkippedDraw } from '../deferred-programs'
import { scenePendingWork } from '../perf-pending-work'
import { roomProbeBindings } from './room-pmrem'
import { daylightUniforms } from './runtime'
import { createSvgfDenoiser, ULTRA_SVGF_CONVERGE_FRAMES } from './ultra-svgf'
import { clearRain, stepRain } from './weather-rain'

function setup() {
  const camera = new PerspectiveCamera(50, 1.2, 0.2, 100)
  const pass = new PassNode('color', new Scene(), camera)
  pass.setMRT(mrt({ output, velocity }))
  pass.setSize(12, 10)
  Object.assign(pass.getTexture('depth').image, { width: 12, height: 10 })
  const trace = new RTTNode(vec4(1), 6, 5)
  const volume = { ready: vec4(1), revision: 0, lampRevision: 0 }
  const svgf = createSvgfDenoiser(pass, trace, undefined, volume)
  const renderer = new WebGPURenderer({
    canvas: { width: 12, height: 10, style: {} } as HTMLCanvasElement,
  })
  let draws = 0
  renderer.render = () => {
    draws++
  }
  const frame = new NodeFrame()
  frame.renderer = renderer
  frame.updateBeforeNode = (node) => {
    if (node === trace) draws++
  }
  return {
    camera,
    renderer,
    svgf,
    volume,
    /** One frame: how many passes it drew, and the weight it gave its new sample. */
    step() {
      draws = 0
      frame.frameId++
      svgf.output.updateBefore(frame)
      const alpha = svgf.resetHistory.value ? 1 : svgf.accumulate.value
      return { draws, alpha }
    },
    dispose() {
      svgf.dispose()
      trace.dispose()
      pass.dispose()
    },
  }
}

let ctx: ReturnType<typeof setup>
beforeEach(() => {
  ctx = setup()
})
afterEach(() => ctx.dispose())

/** What each sample weighs in the last image, oldest first. */
const weights = (alphas: number[]) =>
  alphas.map((alpha, i) => alphas.slice(i + 1).reduce((w, next) => w * (1 - next), alpha))

test('a still view averages its 24 samples with equal weights, then freezes', () => {
  const frames = Array.from({ length: ULTRA_SVGF_CONVERGE_FRAMES }, ctx.step)
  // Trace, accumulation and filter.
  expect(frames.every(({ draws }) => draws === 3)).toBe(true)
  expect(frames.map(({ alpha }) => alpha)).toEqual(frames.map((_, i) => 1 / (i + 1)))
  for (const weight of weights(frames.map(({ alpha }) => alpha)))
    expect(weight).toBeCloseTo(1 / ULTRA_SVGF_CONVERGE_FRAMES, 12)
  const phase = ctx.svgf.frameJitter.value
  for (let i = 0; i < 60; i++) expect(ctx.step().draws).toBe(0)
  expect(ctx.svgf.frameJitter.value).toBe(phase)
})

test('the average starts once every pass of it has its program', () => {
  const { render } = ctx.renderer
  ctx.renderer.render = (...args) => {
    countSkippedDraw()
    return render(...args)
  }
  for (let i = 0; i < 2 * ULTRA_SVGF_CONVERGE_FRAMES; i++)
    expect(ctx.step()).toEqual({ draws: 3, alpha: 1 })
  ctx.renderer.render = render
  const frames = Array.from({ length: ULTRA_SVGF_CONVERGE_FRAMES }, ctx.step)
  expect(frames.map(({ alpha }) => alpha)).toEqual(frames.map((_, i) => 1 / (i + 1)))
  expect(ctx.step().draws).toBe(0)
})

test('a moving view keeps the responsive blend, and its history fades once it stops', () => {
  for (let i = 0; i < 30; i++) ctx.step()
  for (let i = 0; i < 10; i++) {
    ctx.camera.position.x += 0.01
    ctx.camera.updateMatrixWorld()
    expect(ctx.step()).toEqual({ draws: 3, alpha: 0 })
  }
  const still: number[] = []
  for (let frame = ctx.step(); frame.draws; frame = ctx.step()) still.push(frame.alpha)
  expect(still).toHaveLength(ULTRA_SVGF_CONVERGE_FRAMES - 1)
  const [history, ...samples] = weights([1, ...still])
  expect(history).toBeLessThan(0.16)
  // No single noisy sample may stand out after the stop.
  expect(Math.max(...still)).toBeLessThanOrEqual(0.2)
  for (const weight of samples) expect(weight).toBeCloseTo(samples[0]!, 12)
})

/** Weight of the newest sample where a smooth surface mirrors the room. */
const mirrored = ({ alpha }: { alpha: number }) => alpha + (1 - alpha) * ctx.svgf.alone.value

test('the newest reflection stands alone while the eye travels, not while it only turns', () => {
  const move = (change: () => void) => {
    change()
    ctx.camera.updateMatrixWorld()
    return mirrored(ctx.step())
  }
  for (let i = 0; i < 30; i++) ctx.step()
  for (let i = 0; i < 5; i++) expect(move(() => (ctx.camera.rotation.y += 0.02))).toBe(0)
  for (let i = 0; i < 5; i++) expect(move(() => (ctx.camera.position.x += 0.01))).toBe(1)
  expect(Math.abs(ctx.svgf.travel.value.x)).toBeGreaterThan(0.01)
  expect(move(() => (ctx.camera.rotation.y += 0.02))).toBe(0)
})

test('after a walk the reflections of a still view average their samples with equal weights', () => {
  for (let i = 0; i < 30; i++) ctx.step()
  for (let i = 0; i < 10; i++) {
    ctx.camera.position.x += 0.01
    ctx.camera.updateMatrixWorld()
    ctx.step()
  }
  const still: number[] = []
  for (let frame = ctx.step(); frame.draws; frame = ctx.step()) still.push(mirrored(frame))
  expect(still).toHaveLength(ULTRA_SVGF_CONVERGE_FRAMES - 1)
  for (const weight of weights([1, ...still]))
    expect(weight).toBeCloseTo(1 / ULTRA_SVGF_CONVERGE_FRAMES, 12)
})

test('a view that never travelled averages its reflections as everything else', () => {
  for (let i = 0; i < ULTRA_SVGF_CONVERGE_FRAMES; i++) {
    ctx.step()
    expect(ctx.svgf.alone.value).toBe(0)
  }
})

test('the accumulation compiles with one texture and one sampler for each of its four images', () => {
  const { renderer, camera } = ctx
  let accumulation: QuadMesh | undefined
  const render = renderer.render
  renderer.render = (mesh, view) => {
    accumulation ??= mesh as unknown as QuadMesh
    return render.call(renderer, mesh, view)
  }
  ctx.step()
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  expect((accumulation!.material as NodeMaterial).name).toBe('Ultra_SVGF_TemporalMat')
  const builder = new WGSLNodeBuilder(accumulation!, renderer) as WGSLNodeBuilder & {
    build(): void
    fragmentShader: string
  }
  Object.assign(builder, { camera, scene: new Scene() })
  builder.build()
  const wgsl = builder.fragmentShader
  expect(wgsl).toContain('svgfGlossy( ')
  const bound = wgsl.split('\n').filter((line) => line.includes('@binding'))
  expect(bound.filter((line) => /: sampler/.test(line))).toHaveLength(4)
  expect(bound.filter((line) => line.includes('texture_'))).toHaveLength(4)
})

test('a settled image wakes for scene changes the camera cannot see', () => {
  const settle = () => {
    let frames = 0
    while (ctx.step().draws) frames++
    return frames
  }
  settle()
  const { geometryRevision } = useViewer.getState()
  try {
    for (const change of [
      () => useViewer.setState({ geometryRevision: geometryRevision + 1 }),
      () => ctx.volume.lampRevision++,
      () => ctx.volume.revision++,
    ]) {
      change()
      expect(settle()).toBe(ULTRA_SVGF_CONVERGE_FRAMES)
    }
  } finally {
    useViewer.setState({ geometryRevision })
  }
  settle()
  const done = scenePendingWork.begin('svgf-test')
  for (let i = 0; i < 40; i++) expect(ctx.step().draws).toBe(3)
  done()
  expect(settle()).toBe(ULTRA_SVGF_CONVERGE_FRAMES - 1)
})

test('the reflections of a still view follow the rain on the ground until it is dry again', () => {
  while (ctx.step().draws);
  try {
    // Long past the soak: the rings go on.
    for (let i = 0; i < 1200; i++) {
      stepRain(1, 1 / 60)
      expect(ctx.step().draws).toBe(3)
    }
    let drying = 0
    for (; ctx.step().draws; drying++) stepRain(0, 1 / 60)
    expect(drying).toBeGreaterThan(29 * 60)
    for (let i = 0; i < 60; i++) {
      stepRain(0, 1 / 60)
      expect(ctx.step().draws).toBe(0)
    }
  } finally {
    clearRain()
  }
})

test('a room probe that starts or stops serving reflections starts the average over', () => {
  while (ctx.step().draws);
  const probes = roomProbeBindings(ctx.renderer)
  const box = new Box3(new Vector3(), new Vector3(4, 3, 4))
  // The materials swap their lamp highlights for the cube in the same frame: what the old
  // reflections had taken off belongs to no pixel any more.
  for (const change of [
    () => probes.publish(0, 0, { box, origin: new Vector3(2, 1.5, 2) }),
    () => probes.unpublish(0),
    () => {
      probes.roomCount.value = 3
    },
    () => probes.reset(1, 2),
  ]) {
    change()
    expect(ctx.step()).toEqual({ draws: 3, alpha: 1 })
    let frames = 1
    while (ctx.step().draws) frames++
    expect(frames).toBe(ULTRA_SVGF_CONVERGE_FRAMES)
  }
})

test.each(['emitterExpInv', 'cameraOutside'] as const)(
  'the average follows %s until it rests',
  (name) => {
    const uniform = daylightUniforms[name] as { value: number }
    const before = uniform.value
    try {
      while (ctx.step().draws);
      // The eye adapts for longer than the average lasts.
      for (let i = 0; i < 60; i++) {
        uniform.value *= 0.98
        expect(ctx.step().draws).toBe(3)
      }
      let frames = 0
      while (ctx.step().draws) frames++
      expect(frames).toBe(ULTRA_SVGF_CONVERGE_FRAMES - 1)
    } finally {
      uniform.value = before
    }
  },
)
