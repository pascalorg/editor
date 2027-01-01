import { LightProbeGrid } from 'three/addons/lighting/LightProbeGrid.js'
import { lightProbeGridIrradiance } from 'three/addons/tsl/lighting/LightProbeGridNode.js'
import {
  context,
  cubeTexture,
  equirectDirection,
  Fn,
  float,
  int,
  materialColor,
  positionWorld,
  uv,
  vec3,
} from 'three/tsl'
import {
  AmbientLight,
  BackSide,
  Box3,
  BoxGeometry,
  DataTexture,
  DirectionalLight,
  FloatType,
  InstancedMesh,
  LinearMipMapLinearFilter,
  Matrix4,
  Mesh,
  MeshStandardNodeMaterial,
  NodeMaterial,
  PMREMGenerator,
  QuadMesh,
  RenderTarget,
  RepeatWrapping,
  Scene,
  Vector3,
  WebGPURenderer,
} from 'three/webgpu'
import {
  installGpuWorkCounters,
  readGpuWorkCounters,
  resetGpuWorkCounters,
} from '../../gpu-pass-timing'
import { installDaylightMaterialHooks } from '../material-hooks'
import { RoomBakeBudget } from '../room-bake-budget'
import { RoomGIGrid } from '../room-gi-grid'
import { RoomProbeCapture, roomProbeBindings, type roomProbeBox } from '../room-pmrem'
import { setDaylightRenderer } from '../runtime'

function compare(a: Float32Array, b: Float32Array) {
  let total = 0,
    delta = 0,
    squared = 0,
    peak = 0
  for (let i = 0; i < a.length; i += 4) {
    for (const [c, weight] of [0.2126, 0.7152, 0.0722].entries()) {
      total += a[i + c]! * weight
      delta += (b[i + c]! - a[i + c]!) * weight
      squared += (b[i + c]! - a[i + c]!) ** 2
      peak = Math.max(peak, a[i + c]!)
    }
  }
  if (!(total > 0)) throw new Error('Empty reference capture')
  return {
    meanLumaDeltaPct: (100 * delta) / total,
    psnrDb: 10 * Math.log10(peak ** 2 / (squared / (a.length * 0.75))),
  }
}

// Run in a fresh Chrome WebGPU device. Compare linear HDR samples before display conversion.
export async function roomRadiance(mode: 'original' | 'detail' | 'stress' = 'detail') {
  const renderer = new WebGPURenderer()
  await renderer.init()
  installDaylightMaterialHooks()
  setDaylightRenderer(renderer, true)
  const device = (renderer.backend as { device: GPUDevice }).device
  const gpuErrors: string[] = []
  device.addEventListener('uncapturederror', (event) => gpuErrors.push(event.error.message))
  const adapter = device?.adapterInfo
  if (!adapter || adapter.isFallbackAdapter) throw new Error('Hardware WebGPU is required')
  const scene = new Scene()
  const geometry = new BoxGeometry(4, 3, 4)
  const map = new DataTexture(new Uint8Array([180, 150, 255, 255]), 1, 1)
  map.needsUpdate = true
  const normalMap = new DataTexture(new Uint8Array([132, 125, 255, 255, 123, 130, 255, 255]), 2, 1)
  normalMap.wrapS = normalMap.wrapT = RepeatWrapping
  normalMap.repeat.set(512, 512)
  normalMap.generateMipmaps = true
  normalMap.minFilter = LinearMipMapLinearFilter
  normalMap.needsUpdate = true
  const surfaces = Array.from({ length: 6 }, (_, i) => {
    const m = new MeshStandardNodeMaterial({
      side: BackSide,
      color: [0x9ca6a2, 0xa86652, 0xcac0ae, 0x596557, 0x8c979d, 0x827467][i],
      map,
      roughness: 0.2 + i * 0.12,
      metalness: i === 3 ? 0.64 : 0,
      aoMap: map,
      normalMap: mode !== 'original' && i % 2 ? normalMap : null,
      roughnessMap: mode !== 'original' && i < 4 ? map : null,
      metalnessMap: mode !== 'original' && i === 3 ? map : null,
      aoMapIntensity: 0.6,
    })
    m.colorNode = materialColor.mul(positionWorld.x.mul(1.7).sin().mul(0.15).add(0.85))
    if (i === 4) m.emissiveNode = vec3(0.55, 0.28, 0.12).mul(uv().y)
    return m
  })
  const box = new Mesh(geometry, surfaces)
  const light = new DirectionalLight(0xfff0cc, 1.5)
  light.position.set(1, 2, -1)
  scene.add(box, light, new AmbientLight(0xe4efff, 0.75))
  const room = {
    bounds: new Box3(new Vector3(-2, -1.5, -2), new Vector3(2, 1.5, 2)),
    levelIndex: 0,
    centroid: new Vector3(0, -1.5, 0),
    ceilingY: 1.5,
    enclosed: true,
    skyVisibility: 1,
    portals: [],
    zone: {
      polygon: [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ],
    },
  } as Parameters<typeof roomProbeBox>[0]
  const rooms = [room]
  const gi = new RoomGIGrid(8),
    referenceGrid = new LightProbeGrid(4, 3, 4, 4, 3, 4)
  const probes = new RoomProbeCapture(renderer, context({})),
    generator = new PMREMGenerator(renderer)
  const size = 128
  const rt = new RenderTarget(size, size / 2, { type: FloatType, depthBuffer: false })
  const quad = new QuadMesh()
  const sample = async (node: NodeMaterial['fragmentNode']) => {
    const material = new NodeMaterial()
    material.fragmentNode = node
    quad.material = material
    renderer.setRenderTarget(rt)
    quad.render(renderer)
    const result = (await renderer.readRenderTargetPixelsAsync(
      rt,
      0,
      0,
      size,
      size / 2,
    )) as Float32Array
    renderer.setRenderTarget(null)
    material.dispose()
    return result
  }
  const pipelines = new Map<string, number>()
  const create = device.createRenderPipeline
  const createAsync = device.createRenderPipelineAsync
  const compute = device.createComputePipeline
  let computePipelines = 0
  let pass = 'PMREM'
  const record = (descriptor: GPURenderPipelineDescriptor) => {
    const key = pass + '/' + descriptor.label
    pipelines.set(key, (pipelines.get(key) ?? 0) + 1)
  }
  device.createRenderPipeline = function (desc) {
    record(desc)
    return create.call(this, desc)
  }
  device.createRenderPipelineAsync = function (desc) {
    record(desc)
    return createAsync.call(this, desc)
  }
  device.createComputePipeline = function (desc) {
    computePipelines++
    return compute.call(this, desc)
  }
  try {
    if (mode === 'stress') {
      // 6,300 ordinary meshes (including the room shell), 700 batches of eight.
      // Distribute 1/8 inside the capture bounds, and the rest across nearby storeys.
      const detail = new BoxGeometry(0.06, 0.06, 0.06)
      const material = new MeshStandardNodeMaterial({ color: 0xb18a72, roughness: 0.7 })
      const translation = new Matrix4()
      for (let i = 1; i < 7000; i++) {
        const mesh =
          i % 10 === 1 ? new InstancedMesh(detail, material, 8) : new Mesh(detail, material)
        if (mesh instanceof InstancedMesh) {
          for (let j = 0; j < mesh.count; j++)
            mesh.setMatrixAt(j, translation.makeTranslation(0, j * 0.08, 0))
        }
        mesh.position.set(
          ((i * 13) % 97) / 25 - 1.9,
          (Math.floor(i / 10) % 8) * 3 - 1,
          ((i * 7) % 89) / 23 - 1.9,
        )
        scene.add(mesh)
      }
      installGpuWorkCounters(device)
      resetGpuWorkCounters()
      const budget = new RoomBakeBudget()
      let frames = 0,
        pmremSlices = 0,
        giSlices = 0,
        pmremMs = 0,
        giMs = 0
      renderer.info.autoReset = false
      let maxPMREMDraws = 0,
        maxGIDraws = 0
      let preferPMREM = true
      const start = performance.now()
      let last = start
      while (probes.hasPendingWork(rooms, [true]) || gi.hasPendingWork(1)) {
        await new Promise(requestAnimationFrame)
        const now = performance.now()
        if (now - start > 12000) throw new Error('7,000-mesh camera-room timeout')
        const dt = (now - last) / 1000
        last = now
        frames++
        const drawsBefore = renderer.info.render.drawCalls
        budget.beginFrame(now)
        const allowed = budget.canSubmit(now)
        const update = (admit: boolean) =>
          probes.update(scene, rooms, [0], [true], 'stress', false, dt, [0], admit)
        let reflection = preferPMREM && update(allowed)
        const grid = gi.tick(renderer, scene, rooms, () => 0, dt, renderer.contextNode, {
          order: [0],
          canSubmit: allowed && !reflection,
        })
        if (!preferPMREM) reflection = update(allowed && !grid)
        if (reflection || grid) {
          preferPMREM = grid
          budget.charge(
            performance.now() - now,
            grid ? gi.completion! : device.queue.onSubmittedWorkDone(),
          )
        }
        const draws = renderer.info.render.drawCalls - drawsBefore
        if (grid) {
          giSlices++
          maxGIDraws = Math.max(maxGIDraws, draws)
        }
        if (reflection) {
          pmremSlices++
          maxPMREMDraws = Math.max(maxPMREMDraws, draws)
        }
        if (!pmremMs && roomProbeBindings(renderer).metadata.value.image.data[3])
          pmremMs = performance.now() - start
        if (!giMs && gi.published.value) giMs = performance.now() - start
      }
      await device.queue.onSubmittedWorkDone()
      const settledMs = performance.now() - start
      const counters = readGpuWorkCounters()
      if (
        !pmremMs ||
        !giMs ||
        !counters.bytesUploaded ||
        counters.bytesUploaded >= 1e9 ||
        Math.min(maxPMREMDraws, maxGIDraws) < 64 ||
        counters.renderPipelines > 13 ||
        pmremMs > 2500 ||
        gpuErrors.length
      )
        throw new Error(JSON.stringify({ pmremMs, giMs, counters, gpuErrors }))
      for (const mesh of scene.children) if (mesh instanceof InstancedMesh) mesh.dispose()
      detail.dispose()
      material.dispose()
      return {
        meshes: 7000,
        instancedMeshes: 700,
        instances: 5600,
        frames,
        pmremSlices,
        giSlices,
        pmremMs,
        giMs,
        settledMs,
        maxPMREMDraws,
        maxGIDraws,
        ...counters,
        gpuErrors,
      }
    }
    for (let i = 0; probes.hasPendingWork(rooms, [true]) && i < 300; i++) {
      probes.update(scene, rooms, [0], [true], 'fixture', false, 0.1, [0])
      await device.queue.onSubmittedWorkDone()
    }
    const bindings = roomProbeBindings(renderer)
    if (!bindings.metadata.value.image.data[3]) throw new Error('No reflection layer')
    pass = 'GI'
    for (let i = 0; gi.hasPendingWork(1) && i < 500; i++) {
      gi.tick(renderer, scene, rooms, () => 0, 0.1, renderer.contextNode, { order: [0] })
      await gi.completion
    }
    if (!gi.published.value) throw new Error('No GI tile')
    device.createRenderPipeline = create
    device.createRenderPipelineAsync = createAsync
    device.createComputePipeline = compute
    const normal = equirectDirection()
    const row = uv().y.mul(3)
    const p = vec3(uv().x.sub(0.5).mul(3), row.floor().sub(1), row.fract().sub(0.5).mul(3))
    const options = { cubemapSize: 8, near: 0.05, far: 12 }
    referenceGrid.bake(renderer, scene, { ...options, pass: 0 })
    const direct = await sample(lightProbeGridIrradiance(referenceGrid, p, normal))
    referenceGrid.bake(renderer, scene, { ...options, pass: 1 })
    const nativeGI = await sample(lightProbeGridIrradiance(referenceGrid, p, normal))
    const bounceGainPct = compare(direct, nativeGI).meanLumaDeltaPct
    if (!(bounceGainPct > 1)) throw new Error('Reference has no measurable indirect bounce')
    const roomGI = await sample(
      Fn(() => gi.irradiance(int(0), p, normal, vec3(-2, -1.5, -2), vec3(4, 3, 4)))(),
    )
    const giResult = compare(nativeGI, roomGI)
    const reference = generator.fromScene(scene, 0, 0.02, 12)
    const pmrem = []
    const pictures = [[nativeGI, roomGI]]
    for (let mip = 0; mip <= 5; mip++) {
      const expected = await sample(cubeTexture(reference.texture).sample(normal).level(float(mip)))
      const actual = await sample(bindings.samples.sample(uv()).depth(int(0)).level(float(mip)).rgb)
      pmrem.push(compare(expected, actual))
      if (mip === 0 || mip === 3) pictures.push([expected, actual])
    }
    const canvas = document.createElement('canvas')
    canvas.width = size * 2
    canvas.height = (size / 2) * pictures.length
    const ctx = canvas.getContext('2d')!
    pictures.forEach((pair, y) => {
      pair.forEach((pixels, x) => {
        const image = ctx.createImageData(size, size / 2)
        for (let i = 0; i < pixels.length; i++)
          image.data[i] = i % 4 === 3 ? 255 : 255 * Math.max(0, pixels[i]!) ** (1 / 2.2)
        ctx.putImageData(image, x * size, (y * size) / 2)
      })
    })
    document.body.replaceChildren(canvas)
    reference.dispose()
    return {
      adapter: adapter.vendor,
      gpuErrors,
      gi: giResult,
      bounceGainPct,
      pmrem,
      pipelines: Object.fromEntries(pipelines),
      computePipelines,
    }
  } finally {
    device.createRenderPipeline = create
    device.createRenderPipelineAsync = createAsync
    device.createComputePipeline = compute
    gi.reset()
    referenceGrid.dispose()
    probes.dispose()
    generator.dispose()
    rt.dispose()
    for (const surface of surfaces) surface.dispose()
    geometry.dispose()
    normalMap.dispose()
    map.dispose()
    setDaylightRenderer(renderer, false)
    renderer.dispose()
  }
}
