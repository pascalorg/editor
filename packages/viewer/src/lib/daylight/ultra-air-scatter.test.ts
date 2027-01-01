import { expect, test } from 'bun:test'
import { PerspectiveCamera, Vector3, WebGPUCoordinateSystem } from 'three'
import { type CpuTexture, compileWgsl } from './__tests__/wgsl-cpu'
import { traceWgsl } from './ultra-sdf-trace'

const source = traceWgsl(false)
const { ultraTrace } = compileWgsl(
  `${source.slice(0, source.indexOf('fn viewPoint('))}
fn viewPoint(uv:vec2f, z:f32, inverse:mat4x4f) -> vec3f {
  let p = inverse * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), z, 1.0);
  return p.xyz / p.w;
}`,
  { hizContactReflection: () => [0, 0, 0, 0] } as unknown as Record<string, CpuTexture>,
)
/** By name, so a new input of the trace does not shift the others. */
const inputs = [
  ...source.slice(source.indexOf('('), source.indexOf(') ->')).matchAll(/(\w+):/g),
].map(([, name]) => name!)

const eye = new PerspectiveCamera(50, 1, 0.1, 2000)
eye.coordinateSystem = WebGPUCoordinateSystem
eye.updateMatrixWorld()
eye.updateProjectionMatrix()
const matrix = ({ elements }: { elements: number[] }) => {
  const columns = [0, 1, 2, 3].map((i) => elements.slice(i * 4, i * 4 + 4))
  return Object.assign([...columns], { columns })
}
const flat = (value: unknown) => ({ size: [1, 1], load: () => value })
const open = { sample: () => [0, 0, 0, 10] }

/** What the trace adds to a matte wall `distance` metres ahead, in air full of lamplight. */
function light(distance: number, indoors: number, key = 0, lamp = [5, 5, 5]) {
  const z = new Vector3(0, 0, -distance).project(eye).z
  const values: Record<string, unknown> = {
    uv: [0.5, 0.5],
    ready: 1,
    depth: flat(z),
    normal: flat([0.5, 0.5, 1, 1]),
    beauty: flat([0.02, 0.02, 0.02, 1]),
    reflection: flat([0, 0, 0, 0.9]),
    surface: flat([0, 0.04, 0, 0]),
    projection: matrix(eye.projectionMatrix),
    inverse: matrix(eye.projectionMatrixInverse),
    world: matrix(eye.matrixWorld),
    // The wall stands outside both cascades: only the air in front of it is traced.
    centre0: [0, 0, 60],
    centre1: [0, 0, -5],
    cache0: open,
    cache1: open,
    wide1: { sample: () => [0, 0, 0, 1] },
    air1: { sample: () => [...lamp, 1] },
    sun: [0, 0, -1],
    key: [key, key, key],
    ao: 1,
    keyRG: flat([0, 0, 0, 0]),
    portals: flat([0, 0, 0, 0]),
    portalCount: 0,
    skyRefl: [0, 0, 0],
    windowGain: 0,
    windowGlaze: 1,
    indoors,
    frameJitter: 0.5,
    shade: flat([0, 0, 0, 1]),
  }
  return (ultraTrace!(...inputs.map((name) => values[name] ?? 0)) as number[]).slice(0, 3)
}
const added = (...view: Parameters<typeof light>) => light(...view)[0]!

test('lamps in the open air never veil what is opaque and leave the sky and glass behind it dark', () => {
  for (const distance of [30, 60, 150]) {
    expect(Math.abs(added(distance, 0))).toBeLessThan(0.001)
    // A hall keeps a haze, under its ceiling.
    expect(added(distance, 1)).toBeGreaterThan(0.02)
    expect(added(distance, 1)).toBeLessThan(0.111)
    // Outside, the sun still lights the air.
    expect(added(distance, 0, 3)).toBeGreaterThan(added(distance, 0) + 0.001)
  }
})

test('the air of a hall keeps the hue of its lamps, however long the hall', () => {
  for (const distance of [10, 40, 140]) {
    const [r, g, b] = light(distance, 1, 0, [8, 4, 2]).map((v) => v + 0.0005)
    expect(g! / r!).toBeCloseTo(0.5, 1)
    expect(b! / r!).toBeCloseTo(0.25, 1)
  }
})
