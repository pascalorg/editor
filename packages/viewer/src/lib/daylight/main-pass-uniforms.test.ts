import { afterEach, expect, spyOn, test } from 'bun:test'
import { PerspectiveCamera, Scene } from 'three'
import { context, uniform } from 'three/tsl'
import { type ContextNode, type Node, type UniformNode, WebGPURenderer } from 'three/webgpu'
import {
  getMainBeautyRenderTarget,
  getRenderImmutabilityEpoch,
  setMainBeautyRenderTarget,
} from '../../engine/static-render-immutability'
import { IndirectAOScenePass } from './indirect-ao'
import {
  getMainPassUniformTwins,
  installMainPass,
  withMainPassUniformOverrides,
} from './main-pass-uniforms'
import { daylightRoomContext } from './room-context'
import { roomProbeBindings } from './room-pmrem'
import { daylightRooms } from './rooms'

type AnyUniform = UniformNode<string, any> & { updateType: string }
type Loose = Record<string, any>

function stubRenderer(): WebGPURenderer & Loose {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  // Real r187 WGSL in Bun: only the absent device and extension queries are replaced.
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  Object.assign(renderer.backend, {
    renderer,
    extensions: { has: () => false, get: () => null },
    device: { limits: { maxSampledTexturesPerShaderStage: 32 } },
  })
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  return renderer
}

// Three looks for one behind each texture that another test file has built for WebGL. Bun has none.
globalThis.ImageBitmap ??= class {} as unknown as typeof ImageBitmap

const twinOf = (node: unknown, renderer?: object) =>
  getMainPassUniformTwins(renderer).get(node as Node)!() as AnyUniform

const hooksOf = (value: Loose) => Object.keys(value).filter((key) => key !== 'overrideNodes')

afterEach(() => setMainBeautyRenderTarget(null))

test('a twin copies the current value of its base on each render', () => {
  for (const node of getMainPassUniformTwins().keys()) {
    const base = node as unknown as AnyUniform
    const twin = twinOf(base)
    const before = base.value
    const next = typeof before === 'number' ? before + 0.375 : before.clone().addScalar(0.375)
    base.value = next
    try {
      twin.update({} as never)
      // Those with a callback of their own take its value, not the one written here.
      expect(twin.value).toEqual(base.value)
      if (base.updateType === 'none') expect(twin.value).toEqual(next)
    } finally {
      base.value = before
      twin.update({} as never)
    }
  }
})

test('the table layout twins repack the table first, as their base did', () => {
  const renderer = stubRenderer()
  const lut = daylightRooms.map.lut.forRenderer(renderer) as unknown as Loose
  const sync = spyOn(lut as { sync(): void }, 'sync').mockImplementation(() => {
    lut.width.value = 777
  })
  const width = twinOf(lut.width, renderer)
  width.update({} as never)
  expect(sync).toHaveBeenCalled()
  expect(width.value).toBe(777)
  for (const offset of Object.values(lut.offsets)) {
    sync.mockClear()
    twinOf(offset, renderer).update({} as never)
    expect(sync).toHaveBeenCalled()
  }
  const probes = roomProbeBindings(renderer)
  expect(getMainPassUniformTwins(renderer).has(probes.roomCount as unknown as Node)).toBe(true)
  // Another renderer has another table: its nodes must not be replaced by these.
  expect(getMainPassUniformTwins(stubRenderer()).has(lut.width)).toBe(false)
  sync.mockRestore()
})

test('the overrides join the context flat and leave the original alone', () => {
  const own = uniform(1)
  const replacement = () => uniform(2) as unknown as Node
  const getIndirect = () => null
  const base = context({
    getIndirect,
    overrideNodes: new Map([[own as unknown as Node, replacement]]),
  } as never) as unknown as ContextNode<Loose>
  const merged = withMainPassUniformOverrides(base).value as Loose
  expect(merged.getIndirect).toBe(getIndirect)
  expect(merged.overrideNodes.get(own)).toBe(replacement)
  expect(merged.overrideNodes.size).toBe(1 + getMainPassUniformTwins().size)
  expect((base.value as Loose).overrideNodes.size).toBe(1)
  expect(hooksOf(withMainPassUniformOverrides(null).value as Loose)).toEqual([])
})

test('the room context of captures and snapshots never carries the twins', () => {
  const room = daylightRoomContext() as unknown as ContextNode<Loose>
  withMainPassUniformOverrides(room, stubRenderer())
  expect(room.value as Loose).not.toHaveProperty('overrideNodes')
  expect(daylightRoomContext().value as Loose).not.toHaveProperty('overrideNodes')
})

test('a pass that was replaced refreshes nothing when it is resized or released', () => {
  const [old, next] = [0, 1].map(
    () => new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera()),
  ) as [IndirectAOScenePass, IndirectAOScenePass]
  for (const pass of [old, next]) installMainPass(pass, stubRenderer(), null)
  const epoch = getRenderImmutabilityEpoch()
  old.setSize(64, 32)
  old.dispose()
  expect(getRenderImmutabilityEpoch()).toBe(epoch)
  next.setSize(64, 32)
  expect(getRenderImmutabilityEpoch()).toBeGreaterThan(epoch)
  next.dispose()
})

test('without rooms the pass keeps no context, so its programs survive a pipeline rebuild', () => {
  const pass = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
  installMainPass(pass, stubRenderer(), null)
  expect(pass.contextNode).toBe(null)
  expect(getMainBeautyRenderTarget()).toBe(pass.renderTarget)
  pass.dispose()
})
