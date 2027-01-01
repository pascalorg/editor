import { expect, test } from 'bun:test'
import {
  Box3,
  BoxGeometry,
  DirectionalLight,
  Mesh,
  MeshStandardMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  RenderTarget,
  Scene,
  Vector3,
} from 'three'
import type { ShadowNode } from 'three/webgpu'
import { fitShadowToBounds } from '../../components/viewer/lights'
import { createRecordedRenderer } from '../../engine/__tests__/gpu-recorder'
import { classifyGpuPass } from '../gpu-pass-timing'
import { DepthOnlyShadowMap } from './depth-only-shadow'
import { attachUltraCsm } from './ultra-csm'

const TO_SUN = new Vector3(0.45, 0.8, 0.4).normalize()
const MAPS = ['2048/2048', '2048/2048', '4096/4096']

type ShadowPipeline = { targets: unknown[]; depth: string; compare: string }

/** A sunlit box drawn by r187's own renderer over an instrumented device. */
async function sunlit({ transmitted = false, reversedDepthBuffer = false } = {}) {
  const { gpu, renderer } = await createRecordedRenderer({ reversedDepthBuffer })
  Object.assign(renderer.shadowMap, { enabled: true, type: PCFShadowMap, transmitted })
  const live = new Set<{ label: string }>()
  const pipelines: ShadowPipeline[] = []
  /** What the shadow maps are cleared to, and how the materials compare with them. */
  const clears = new Set<number>()
  const samplers = new Set<string>()
  const { createTexture, createRenderPipeline, createSampler, createCommandEncoder } = gpu.device
  gpu.device.createSampler = (descriptor: any) => {
    if (descriptor.compare) samplers.add(descriptor.compare)
    return createSampler(descriptor)
  }
  gpu.device.createCommandEncoder = (...args: any[]) => {
    const encoder = createCommandEncoder(...args)
    const { beginRenderPass } = encoder
    encoder.beginRenderPass = (descriptor: any) => {
      const depth = descriptor.depthStencilAttachment
      if (depth) clears.add(depth.depthClearValue)
      return beginRenderPass(descriptor)
    }
    return encoder
  }
  gpu.device.createTexture = (descriptor: any) => {
    const texture = createTexture(descriptor)
    if (!descriptor.label?.startsWith('Shadow')) return texture
    const entry = { label: descriptor.label }
    live.add(entry)
    const { destroy } = texture
    texture.destroy = () => {
      live.delete(entry)
      destroy()
    }
    return texture
  }
  gpu.device.createRenderPipeline = (descriptor: any) => {
    // The beauty target has no depth buffer, so only the shadow maps ask for one.
    if (descriptor.depthStencil)
      pipelines.push({
        targets: [...descriptor.fragment.targets],
        depth: descriptor.depthStencil.format,
        compare: descriptor.depthStencil.depthCompare,
      })
    return createRenderPipeline(descriptor)
  }

  const scene = new Scene()
  const camera = new PerspectiveCamera(50, 1, 0.1, 2000)
  camera.position.set(4, 9, 34)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  const box = new Mesh(new BoxGeometry(4, 4, 4), new MeshStandardMaterial())
  box.castShadow = box.receiveShadow = true
  const sun = new DirectionalLight()
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  sun.shadow.mapSize.set(4096, 4096)
  scene.add(box, sun, sun.target)
  const bounds = new Box3(new Vector3(-8, 0, -8), new Vector3(8, 9, 8))
  fitShadowToBounds(sun, bounds, TO_SUN)
  const { node: csm, detach } = attachUltraCsm(sun, camera)
  const sync = (geometryRevision = 1) =>
    csm.syncInputs({
      geometryRevision,
      shadowSignature: '',
      sunDirection: TO_SUN,
      shadowRadius: 2,
      bounds,
    })
  sync()
  const beauty = new RenderTarget(64, 64, { depthBuffer: false })
  const { nodeFrame } = (renderer as unknown as { _nodes: { nodeFrame: { update(): void } } })
    ._nodes
  /** The attachments of each shadow pass of one frame. */
  const frame = () => {
    nodeFrame.update()
    renderer.setRenderTarget(beauty)
    renderer.render(scene, camera)
    return gpu
      .take()
      .submissions.flat()
      .filter((line) => line.startsWith('pass ') && line.includes('texture depth'))
      .map((line) => line.match(/texture [^/ ]+\/\d+\/\d+/g)!.map((text) => text.slice(8)))
  }
  return { csm, detach, sun, sync, frame, live, pipelines, clears, samplers }
}

for (const reversed of [false, true])
  test(`each cascade is one depth texture: no colour attachment, no colour target, no colour memory (reversed=${reversed})`, async () => {
    const { csm, detach, frame, live, pipelines, clears, samplers } = await sunlit({
      reversedDepthBuffer: reversed,
    })
    expect(frame()).toEqual(MAPS.map((size) => [`depth24plus/${size}`]))
    expect([...live].map(({ label }) => label)).toEqual(MAPS.map(() => 'ShadowDepthTexture'))
    expect(pipelines.length).toBeGreaterThan(0)
    for (const { targets, depth, compare } of pipelines) {
      expect(targets).toEqual([])
      expect(depth).toBe('depth24plus')
      expect(compare).toBe(reversed ? 'greater-equal' : 'less-equal')
    }
    expect([...clears]).toEqual([reversed ? 0 : 1])
    expect([...samplers]).toEqual([reversed ? 'greater-equal' : 'less-equal'])
    for (const { shadow } of csm.lights) {
      expect(shadow.map!.textures).toEqual([])
      expect(classifyGpuPass(shadow.camera, shadow.map)).toBe('shadow')
    }
    detach()
    expect(live.size).toBe(0)
  })

test('the depth of a cascade follows a change of its map size', async () => {
  const { csm, detach, sun, sync, frame, live } = await sunlit()
  frame()
  sun.shadow.mapSize.set(1024, 1024)
  sync(200)
  expect(frame()).toContainEqual(['depth24plus/1024/1024'])
  expect(csm.lights[2]!.shadow.map!.depthTexture!.image).toMatchObject({ width: 1024 })
  expect(live.size).toBe(3)
  detach()
})

test('coloured shadows keep the colour that they read', async () => {
  const { csm, detach, frame, pipelines } = await sunlit({ transmitted: true })
  expect(frame()).toEqual(MAPS.map((size) => [`rgba8unorm/${size}`, `depth24plus/${size}`]))
  expect(pipelines.every(({ targets }) => targets.length === 1)).toBe(true)
  for (const node of csm._shadowNodes as unknown as (ShadowNode & { shadowMap: object })[])
    expect(node.shadowMap).not.toBeInstanceOf(DepthOnlyShadowMap)
  detach()
})
