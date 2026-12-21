// @ts-expect-error — Bun types are not part of the production declaration build.
import { expect, test } from 'bun:test'
import {
  BackSide,
  BoxGeometry,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  Texture,
} from 'three'
import { context, float } from 'three/tsl'
import { MeshPhysicalNodeMaterial, PassNode } from 'three/webgpu'
import {
  blueHourGain,
  HalfResolutionNormalPass,
  IndirectAOScenePass,
  SHADOW_CEILING,
} from './indirect-ao'

test('civil twilight fades continuously between daylight and a bounded night lift', () => {
  expect(blueHourGain()).toBe(0)
  expect(blueHourGain(Number.NaN)).toBe(0)
  expect(blueHourGain(50)).toBe(0)
  expect(blueHourGain(0)).toBe(0)
  expect(blueHourGain(-3)).toBeCloseTo(0.05)
  expect(blueHourGain(-6)).toBe(blueHourGain(-90))
  // The maximum of v * (1 - v/ceiling) is ceiling/4, halfway up the toe.
  expect((255 * blueHourGain(-90) * SHADOW_CEILING) / 4).toBeLessThan(1.15)
})

test('the forward hook preserves authored AO on glazing and combines it on opaque receivers', () => {
  const pass = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
  const roomGI = () => null
  pass.contextNode = context({ getGI: roomGI })
  pass.enableIndirectAO()
  expect((pass.contextNode.value as { getGI: unknown }).getGI).toBe(roomGI)
  const { getAO } = pass.contextNode!.value as {
    getAO: (input: unknown, builder: unknown) => unknown
  }
  const authored = float(0.8)
  expect(getAO(authored, { material: { transparent: true } })).toBe(authored)
  expect(getAO(null, { material: { transmission: 0.8 } })).toBe(null)
  expect(getAO(null, { material: {} })).toBeTruthy()
  expect(getAO(authored, { material: {} })).not.toBe(authored)
  pass.dispose()
})

test('normal pass shares opaque materials by side and forwards authored cutouts', () => {
  const mesh = new Mesh(new BoxGeometry())
  const pass = new HalfResolutionNormalPass(
    new PassNode('color', new Scene(), new PerspectiveCamera()),
  )
  let drawn: unknown
  const render = (material: MeshStandardMaterial | MeshPhysicalNodeMaterial) => {
    pass['activeRenderer'] = {
      renderObject: (...args) => {
        drawn = args[4]
      },
    }
    pass['renderPrepassObject'](
      mesh,
      pass.scene,
      pass.camera,
      mesh.geometry,
      material,
      null,
      null,
      null,
    )
    return drawn
  }
  const opaque = new MeshStandardMaterial()
  const physical = new MeshPhysicalNodeMaterial()
  const shared = render(opaque)
  expect(shared).not.toBe(opaque)
  expect(render(physical)).toBe(shared)
  physical.side = BackSide
  expect(render(physical)).not.toBe(shared)
  physical.userData.skipPrepassDetail = true
  physical.alphaTest = 0.1
  physical.map = new Texture()
  expect(render(physical)).toBe(physical)
  physical.map = null
  physical.alphaTest = 0
  physical.alphaHash = true
  expect(render(physical)).toBe(physical)
  pass.setSize(1280, 800)
  expect([pass.renderTarget.width, pass.renderTarget.height]).toEqual([640, 400])
  pass.dispose()
})
