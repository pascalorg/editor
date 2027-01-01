import { expect, test } from 'bun:test'
import {
  type Camera,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  type Texture,
  Vector3,
  Vector4,
  WebGPUCoordinateSystem,
} from 'three'
import { mrt, output, uniform } from 'three/tsl'
import { type Node, PassNode, WebGPURenderer } from 'three/webgpu'
import { cpuPass } from './__tests__/node-cpu'
import type { CpuTexture } from './__tests__/wgsl-cpu'
import { createContactShadows } from './contact-shadows'
import { NON_RECEIVER_ROUGHNESS_SENTINEL } from './indirect-ao'

const FULL: [number, number] = [1600, 900]
/** The interior view the stippled marble was seen in, with its floor at y = 0. */
const EYE = [-16.8, 1.6, -2.93] as const
const LOOK = [-21.5, 0.08, 3.8] as const
/** The sun there at 16:12 on a December day, 11.8° above the horizon. */
const LOW_SUN = new Vector3(-0.93149, 0.20488, -0.3006)

type Box = { min: number[]; max: number[]; glass?: boolean }
type Setup = {
  tier?: 'high' | 'ultra'
  eye?: readonly number[]
  look?: readonly number[]
  sun?: Vector3
  boxes?: Box[]
  /** Where the floor ends towards −x. */
  floorEdge?: number
  /** How far a normal map leans the shading normal, in radians. */
  lean?: number
  reversed?: boolean
  /** Height of an orthographic frame, in metres. */
  frame?: number
}

/** Contact visibility at a full-resolution pixel of a floor with `boxes` on it. */
function contactPass({
  tier = 'ultra',
  eye = EYE,
  look = LOOK,
  sun = LOW_SUN,
  boxes = [],
  floorEdge = Number.NEGATIVE_INFINITY,
  lean = 0,
  reversed = false,
  frame,
}: Setup) {
  const camera = frame
    ? new OrthographicCamera((-frame * 8) / 9, (frame * 8) / 9, frame / 2, -frame / 2, -50, 200)
    : new PerspectiveCamera(64, FULL[0] / FULL[1], 0.3, 1000)
  Object.assign(camera, { coordinateSystem: WebGPUCoordinateSystem, _reversedDepth: reversed })
  camera.position.fromArray(eye)
  camera.lookAt(look[0]!, look[1]!, look[2]!)
  camera.updateMatrixWorld()
  camera.updateProjectionMatrix()

  const at = (x: number, y: number, z: number, w: number) =>
    new Vector4((x / FULL[0]) * 2 - 1, 1 - (y / FULL[1]) * 2, z, w)
      .applyMatrix4(camera.projectionMatrixInverse)
      .applyMatrix4(camera.matrixWorld)
  const clip = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse)
  const background = reversed ? 0 : 1

  /** Nearest surface through the centre of a texel. Glass writes depth, as three.js has it. */
  const trace = ([px, py]: number[]) => {
    const [a, b] = [0.25, 0.75].map((z) => at(px! + 0.5, py! + 0.5, z, 1))
    const from = a!.divideScalar(a!.w).toArray()
    const to = b!.divideScalar(b!.w).toArray()
    if (reversed) [from, to].reverse()
    const start = reversed ? to : from
    const step = (reversed ? from : to).map((v, i) => v - start[i]!)
    let best = Number.POSITIVE_INFINITY
    let glass = false
    let normal = [lean, 1, -lean]
    const toFloor = -start[1]! / step[1]!
    // An orthographic near plane is behind the eye, so the start may be on either side of it.
    if (step[1]! < 0 && start[0]! + step[0]! * toFloor > floorEdge) best = toFloor
    for (const box of boxes) {
      let enter = Number.NEGATIVE_INFINITY
      let leave = Number.POSITIVE_INFINITY
      let axis = 0
      for (let i = 0; i < 3; i++) {
        const sides = [box.min[i]!, box.max[i]!].map((side) => (side - start[i]!) / step[i]!)
        if (Math.min(...sides) > enter) {
          enter = Math.min(...sides)
          axis = i
        }
        leave = Math.min(leave, Math.max(...sides))
      }
      if (enter < leave && enter < best) {
        best = enter
        glass = box.glass === true
        normal = [0, 1, 2].map((i) => (i === axis ? -Math.sign(step[i]!) : 0))
      }
    }
    if (!Number.isFinite(best)) return { depth: background, glass: false, normal }
    const point = start.slice(0, 3).map((v, i) => v + step[i]! * best)
    const p = new Vector4(point[0], point[1], point[2], 1).applyMatrix4(clip)
    return { depth: Math.fround(p.z / p.w), glass, normal }
  }

  const pass = new PassNode('color', new Scene(), camera)
  pass.setMRT(mrt({ output, normal: output, reflection: output }))
  const pack = (normal: number[]) =>
    new Vector3(...(normal as [number, number, number]))
      .transformDirection(camera.matrixWorldInverse)
      .toArray()
      .map((v) => Math.round((v * 0.5 + 0.5) * 255) / 255)
  const image = (load: (texel: number[]) => unknown) => ({ size: FULL, load }) as CpuTexture
  const textures = new Map<Texture, CpuTexture>([
    [pass.getTexture('depth'), image((texel) => trace(texel).depth)],
    [pass.getTexture('normal'), image((texel) => [...pack(trace(texel).normal), 1])],
    [
      pass.getTexture('reflection'),
      image((texel) => [0, 0, 0, trace(texel).glass ? NON_RECEIVER_ROUGHNESS_SENTINEL : 0.3]),
    ],
  ])
  const contact = createContactShadows({
    renderer: new WebGPURenderer({
      canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
    }),
    ultra: tier === 'ultra',
    high: tier === 'high',
    camera: camera as Camera,
    depth: pass.getTextureNode('depth'),
    normal: pass.getTextureNode('normal'),
    reflection: tier === 'ultra' ? pass.getTextureNode('reflection') : undefined,
    lightDirectionView: uniform(sun.clone().transformDirection(camera.matrixWorldInverse)),
    steps: 4,
  })!
  const half: [number, number] = [FULL[0] / 2, FULL[1] / 2]
  const run = cpuPass(contact.node as Node<'vec4'>, half, textures, reversed)
  contact.dispose()
  pass.dispose()
  return (x: number, y: number) => run(x >> 1, y >> 1)[0]!
}

type Region = [x0: number, y0: number, x1: number, y1: number]
/** The part of a region that is in shadow, one sample per half-resolution pixel. */
function shadowed(visibility: (x: number, y: number) => number, [x0, y0, x1, y1]: Region) {
  let dark = 0
  let all = 0
  for (let y = y0; y < y1; y += 2)
    for (let x = x0; x < x1; x += 2) {
      dark += Number(visibility(x, y) < 1)
      all++
    }
  return dark / all
}

const GREY: Region[] = [
  [490, 450, 530, 480],
  [600, 490, 640, 520],
  [660, 520, 700, 550],
]
const GOLD: Region = [350, 442, 390, 470]
const MIDDLE: Region = [780, 520, 820, 550]
/** 12° high, off to the side of a camera that looks along +z. */
const SIDE_SUN = new Vector3(0.8471, 0.2079, 0.4891)

const empty: [string, Setup, Region[]][] = [
  ['indoor marble', {}, [...GREY, GOLD]],
  ['indoor marble under a normal map', { lean: 0.035 }, [...GREY, GOLD]],
  ['indoor marble in reversed depth', { reversed: true }, [...GREY, GOLD]],
  ['a terrace', { eye: [0, 2.5, 0], look: [0, 0.4, 8], sun: SIDE_SUN }, [MIDDLE]],
  ['an orthographic view', { eye: [0, 4, 0], look: [0, 0, 7], sun: SIDE_SUN, frame: 24 }, [MIDDLE]],
]
for (const [name, setup, regions] of empty)
  test(`a flat floor with nothing on it does not shadow itself: ${name}`, () => {
    const visibility = contactPass(setup)
    expect(regions.map((region) => shadowed(visibility, region))).toEqual(regions.map(() => 0))
  })

test('what stands on the floor still puts its contact in shadow', () => {
  // Three metres from the eye, where the unchanged High trace draws no false hit in this region.
  const base: Region = [640, 540, 800, 600]
  const look = [-18.6, 0.4, -0.4]
  const leg: Box = { min: [-18.3, 0, -0.62], max: [-18.26, 0.5, -0.58] }
  const rug: Box = { min: [-18.5, 0, -0.8], max: [-18.2, 0.015, -0.5] }
  expect(shadowed(contactPass({ look, tier: 'high' }), base)).toBe(0)
  for (const box of [leg, rug]) {
    const high = shadowed(contactPass({ look, boxes: [box], tier: 'high' }), base)
    expect(high).toBeGreaterThan(0.01)
    expect(shadowed(contactPass({ look, boxes: [box] }), base)).toBe(high)
  }
})

test('a glass pane that writes depth puts no shadow on the floor, a solid panel does', () => {
  // The facade stands 8 cm outside the slab.
  const pane: Box = { min: [-19.62, -3, -20], max: [-19.6, 4, 20], glass: true }
  const strip: Region = [1220, 762, 1260, 776]
  const setup = { boxes: [pane], floorEdge: -19.525 }
  expect(shadowed(contactPass(setup), strip)).toBe(0)
  const solid = contactPass({ ...setup, boxes: [{ ...pane, glass: false }] })
  expect(shadowed(solid, strip)).toBeGreaterThan(0.1)
})
