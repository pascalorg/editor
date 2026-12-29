import { expect, test } from 'bun:test'
import { Color, PerspectiveCamera, Scene, Vector3 } from 'three'
import { normalView, uniform, vec4 } from 'three/tsl'
import {
  type ComputeNode,
  type Node,
  NodeFrame,
  NodeMaterial,
  NodeUpdateType,
  PassNode,
  QuadMesh,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import useViewer from '../../store/use-viewer'
import { classifyGpuComputePass } from '../gpu-compute-timing'
import { compileWgsl } from './__tests__/wgsl-cpu'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'
import { ultraMicroTileNormal, ultraMicroTileRoughness } from './ultra-micro-tile'
import { makeInjectKernel } from './ultra-sdf-kernels'
import { CELL_NEAR, GRID_NEAR } from './ultra-sdf-scene'
import { createSdfTrace } from './ultra-sdf-trace'

function fixture(reversedDepth = false) {
  const renderer = new WebGPURenderer({
    canvas: { width: 32, height: 24, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const pass = new PassNode('color', scene, camera)
  const effect = createSdfTrace(
    pass,
    { sunDirection: new Vector3(1, 1, 1), sunIntensity: 2, sunColor: new Color() },
    true,
    { reversedDepth, createWorker: () => null, allowTestFallback: true },
  )
  function compile(node: Node, compute = false) {
    const material = new NodeMaterial()
    material.fragmentNode = node
    const builder = new WGSLNodeBuilder(
      compute ? null! : new QuadMesh(material),
      renderer,
    ) as WGSLNodeBuilder & {
      build(): void
      fragmentShader: string
      computeShader: string
      updateBeforeNodes: Node[]
    }
    Object.assign(builder, { camera, scene, ...(compute ? { compute: node } : {}) })
    builder.build()
    material.dispose()
    return {
      code: compute ? builder.computeShader : builder.fragmentShader,
      before: builder.updateBeforeNodes,
    }
  }
  return {
    effect,
    pass,
    compile,
    camera,
    renderer,
    dispose() {
      effect.dispose()
      pass.dispose()
    },
  }
}

test('r187 builds the kernels of both cascades, the trace and the resolve in either depth convention', () => {
  for (const reversedDepth of [false, true]) {
    const f = fixture(reversedDepth)
    try {
      const { volume, delta, output } = f.effect
      expect(volume.kernels).toHaveLength(5)
      expect(volume.kernels.map((k) => classifyGpuComputePass(k))).toEqual([
        'bake',
        'bake',
        'inject',
        'inject',
        'prefilter',
      ])
      expect(volume.kernels.map((k) => k.dispatchSize)).toEqual([
        [24, 12, 24],
        [24, 16, 24],
        [24, 12, 24],
        [24, 16, 24],
        [12, 8, 12],
      ])

      const shaders = volume.kernels.map((node) => f.compile(node, true))
      for (const { code, before } of shaders) {
        expect(code).toContain('@compute @workgroup_size( 4, 4, 4 )')
        expect(code).toContain('texture_storage_3d<rgba16float, write>')
        expect(code).toContain('textureStore(')
        expect(before).not.toContain(f.pass)
        expect(before).not.toContain(volume.ready)
      }

      const trace = f.compile(output.node)
      expect(trace.before).toContain(volume.ready)
      expect(trace.code).not.toContain('textureSample(')
      expect(trace.code.match(/: texture_3d<f32>/g)).toHaveLength(4)
      expect(f.compile(vec4(delta, 1)).before).toContain(output)
    } finally {
      f.dispose()
    }
  }
})

test('async frame scheduling never blocks frame 0, then bakes once and separates bake/inject/prefilter dispatches', async () => {
  const f = fixture()
  const { ready, textures } = f.effect.volume
  const frame = new NodeFrame()
  const dispatches: string[][] = []
  const oldRevision = useViewer.getState().geometryRevision
  const lighting = daylightRooms.lightingRevision
  let beautyDraws = 0
  f.pass.updateBefore = () => {
    beautyDraws++
    return undefined
  }
  frame.renderer = Object.assign(f.renderer, {
    compute(nodes: ComputeNode | ComputeNode[]) {
      const list = Array.isArray(nodes) ? nodes : [nodes]
      dispatches.push(list.map((n) => n.name))
    },
    // The trace reads another half-resolution target, which draws itself here.
    render() {},
  })
  try {
    expect(ready.updateBeforeType).toBe(NodeUpdateType.FRAME)
    const { before } = f.compile(f.effect.output.node)
    const advance = () => {
      f.camera.updateMatrixWorld()
      frame.update()
      for (let i = 0; i < 2; i++) for (const n of before) frame.updateBeforeNode(n)
    }

    // Frame 0 triggers async extraction and returns immediately with ready=0 (zero compute stall).
    advance()
    expect(ready.value).toBe(0)
    expect(dispatches).toHaveLength(0)

    // Let microtask snapshot complete.
    await Promise.resolve()

    // Frame 1 sees snapshot -> dispatches bake (C0+C1), inject (C0+C1), prefilter (C1).
    advance()
    expect(ready.value).toBe(1)
    expect(dispatches).toHaveLength(3)
    expect(dispatches[0]).toEqual(['Ultra_BakeSDF_C0', 'Ultra_BakeSDF_C1'])
    expect(dispatches[1]).toEqual(['Ultra_InjectRadiance_C0', 'Ultra_InjectRadiance_C1'])
    expect(dispatches[2]).toEqual(['Ultra_PrefilterAir_C1'])

    // Frame 2 (steady, small camera move within deadzone) -> 1 ping-pong pass (prefilter on tick 1).
    const lampsFar = textures[9]!
    const lampsVer = lampsFar.version
    f.camera.position.x = 0.5
    advance()
    expect(lampsFar.version).toBe(lampsVer)
    expect(dispatches).toHaveLength(4)
    expect(dispatches[3]).toEqual(['Ultra_PrefilterAir_C1'])

    // Frame 3 (steady) -> ping-pong inject pass on tick 2.
    advance()
    expect(dispatches).toHaveLength(5)
    expect(dispatches[4]).toEqual(['Ultra_InjectRadiance_C0', 'Ultra_InjectRadiance_C1'])

    // Lighting revision bump immediately refreshes lamps & dispatches BOTH inject + prefilter on f1.
    daylightRooms.lightingRevision++
    advance()
    expect(lampsFar.version).toBe(lampsVer + 1)
    expect(dispatches).toHaveLength(7)
    expect(dispatches[5]).toEqual(['Ultra_InjectRadiance_C0', 'Ultra_InjectRadiance_C1'])
    expect(dispatches[6]).toEqual(['Ultra_PrefilterAir_C1'])

    // Geometry revision bump triggers async rebuild while keeping previous snapshot live.
    const drawn = dispatches.length
    useViewer.setState({ geometryRevision: oldRevision + 1 })
    advance()
    expect(ready.value).toBe(1)
    await Promise.resolve()
    advance()
    expect(dispatches.slice(drawn).flat()).toContain('Ultra_BakeSDF_C0')
    expect(beautyDraws).toBe(7)
  } finally {
    useViewer.setState({ geometryRevision: oldRevision })
    daylightRooms.lightingRevision = lighting
    f.dispose()
  }
})

test('teardown releases all dual-cascade volumes, tables, compute nodes and trace target without touching beauty', () => {
  const { effect, pass } = fixture()
  const { output, volume } = effect
  const material = (output as unknown as { _quadMesh: QuadMesh })._quadMesh.material
  const resources = [...volume.textures, ...volume.kernels, material, output, output.renderTarget!]
  let disposed = 0
  let sceneDisposed = false
  for (const item of resources) {
    item.addEventListener('dispose', () => {
      disposed++
    })
  }
  pass.renderTarget.addEventListener('dispose', () => {
    sceneDisposed = true
  })
  effect.dispose()
  expect(disposed).toBe(resources.length)
  expect(sceneDisposed).toBe(false)
  pass.dispose()
})

test('the light of a voxel reads no neighbour outside the volume', () => {
  const { inject } = compileWgsl(
    (makeInjectKernel(CELL_NEAR, GRID_NEAR, false) as unknown as { code: string }).code,
    { inverseSqrt: (v: number) => 1 / Math.sqrt(v) } as never,
  )
  const read: number[][] = []
  const field = {
    size: [...GRID_NEAR],
    load: (at: number[]) => {
      read.push(at)
      return [0.5, 0.5, 0.5, 0.2]
    },
  }
  // Behind every camera: the voxel takes no light from the screen.
  const nowhere = { columns: Array(4).fill([0, 0, 0, 0]) }
  const none = [0, 0, 0]
  for (const cell of [none, GRID_NEAR.map((size) => size - 1)])
    inject!(cell, field, null, null, 0, 0, none, none, none, nowhere, nowhere)
  expect(read).toHaveLength(14)
  for (const at of read)
    for (const [axis, i] of at.entries()) expect(i).toBeWithin(0, GRID_NEAR[axis]!)
})

test('the micro-tile takes its normal and roughness from no sampler', () => {
  const f = fixture()
  try {
    expect(daylightUniforms.ultraMicroTile.value).toBe(0)
    const { code } = f.compile(
      vec4(ultraMicroTileNormal(normalView), ultraMicroTileRoughness(uniform(0.35))),
    )
    expect(code).not.toContain('textureSample')
    expect(code).not.toContain('textureLoad')
  } finally {
    f.dispose()
  }
})
