import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  DirectionalLight,
  type Light,
  type Material,
  Mesh,
  MeshPhysicalNodeMaterial,
  type NodeFrame,
  PerspectiveCamera,
  Scene,
  SpotLight,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import { GatedSpotLightNode, gateRoomSpot, lightingProfiles, roomSpotMode } from './room-spot-gate'

const fragment = (renderer: WebGPURenderer, material: Material, lights: Light[]) => {
  const mesh = new Mesh(new BoxGeometry(), material)
  const builder = new WGSLNodeBuilder(mesh, renderer) as WGSLNodeBuilder & {
    build(): void
    fragmentShader: string
  }
  const lightsNode = renderer.lighting.createNode(lights)
  Object.assign(builder, { scene: new Scene(), camera: new PerspectiveCamera(), lightsNode })
  builder.build()
  return builder.fragmentShader
}

/** The body of the first block that `condition` guards. */
const block = (code: string, condition: RegExp) => {
  const start = code.indexOf('{', code.search(condition))
  let depth = 0
  for (let i = start; i < code.length; i++) {
    if (code[i] === '{') depth++
    else if (code[i] === '}' && --depth === 0) return code.slice(start, i + 1)
  }
  throw new Error('No such block')
}

test('the flag names a mode, and anything else defaults to gated', () => {
  expect(roomSpotMode('?roomSpots=toggled')).toBe('toggled')
  expect(roomSpotMode('?roomSpots=shared')).toBe('shared')
  expect(roomSpotMode('?perf=1&roomSpots=gated')).toBe('gated')
  for (const search of ['', '?roomSpots', '?roomSpots=1'])
    expect(roomSpotMode(search)).toBe('gated')
})

test('a pass with one lighting is prewarmed once', () => {
  const [a, b] = [{}, {}] as never[]
  expect(lightingProfiles({ getLightingProfile: () => a! })).toEqual(['indoor'])
  expect(
    lightingProfiles({ getLightingProfile: (profile) => (profile === 'indoor' ? a! : b!) }),
  ).toEqual(['exterior', 'indoor'])
})

test('what a gated spot gives is kept, wherever it stands among the lights', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const material = new MeshPhysicalNodeMaterial({ clearcoat: 1, sheen: 1 })
  // Three sorts the lights by id: the spot comes before one and after the other.
  const early = new DirectionalLight()
  const spot = new SpotLight()
  gateRoomSpot(spot)
  const late = new DirectionalLight()
  for (const lights of [[spot], [early, spot], [spot, late], [early, spot, late]]) {
    const main = fragment(renderer, material, lights).split('@fragment')[1]!
    const body = block(main, /if \( \( render\.\w+ > 0\.0 \) \) \{/)
    const start = main.indexOf(body)
    const after = main.slice(start + body.length)
    for (const sum of [
      'directDiffuse',
      'directSpecular',
      'clearcoatSpecularDirect',
      'sheenSpecularDirect',
    ]) {
      const declared = `\t${sum} = vec3<f32>( 0.0, 0.0, 0.0 );`
      expect(main.slice(0, start)).toContain(declared)
      expect(body).toContain(`\t${sum} = ( ${sum} + `)
      expect(body).not.toContain(declared)
      expect(after).not.toContain(declared)
      expect(after).toContain(sum)
    }
    // A constant of the branch is out of reach after it.
    for (const [, name] of body.matchAll(/let (\w+) = /g))
      expect(after).not.toMatch(new RegExp(`\\b${name}\\b`))
  }
})

test('the gate follows the intensity of its spot', () => {
  const spot = new SpotLight(0xffffff, 0)
  const node = new GatedSpotLightNode(spot)
  node.update({} as NodeFrame)
  expect(node.lit.value).toBe(0)
  spot.intensity = 3
  node.update({} as NodeFrame)
  expect(node.lit.value).toBe(1)
})
