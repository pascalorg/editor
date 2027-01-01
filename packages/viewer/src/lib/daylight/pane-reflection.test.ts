import { afterEach, describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  CubeTexture,
  DirectionalLight,
  Mesh,
  type MeshStandardMaterialParameters,
  PerspectiveCamera,
  Scene,
} from 'three'
import { Fn, vec3 } from 'three/tsl'
import {
  LightsNode,
  MeshStandardNodeMaterial,
  type NodeBuilder,
  WebGPURenderer,
} from 'three/webgpu'
import { cpuNode } from './__tests__/node-cpu'
import { compileWgsl } from './__tests__/wgsl-cpu'
import { installDaylightMaterialHooks } from './material-hooks'
import { blendedReflectionNode, twoLayersNode } from './pane-reflection'
import { paneSkyDirection, paneSkyGain, skyEnvironmentNode } from './pane-sky'
import { daylightRoomContext } from './room-context'
import { daylightUniforms, setDaylightRenderer } from './runtime'

const added = cpuNode({ specular: 'vec3', alpha: 'float' }, ({ specular, alpha }) =>
  blendedReflectionNode(specular, alpha),
)
const faces = cpuNode({ fresnel: 'float' }, ({ fresnel }) => vec3(twoLayersNode(0.04, fresnel)))
const SKY = [0.06, 0.08, 0.1]

/** The fragment stage of a glass of the library, as the daylight renderer builds it. */
function glassShader(userData: object, props: MeshStandardMaterialParameters = {}) {
  installDaylightMaterialHooks()
  const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas })
  Object.assign(renderer, {
    hasFeature: () => false,
    _bindings: { getSharedBindGroup: (group: unknown) => group },
  })
  setDaylightRenderer(renderer, true)
  renderer.contextNode = daylightRoomContext(true)
  const cube = Object.assign(new CubeTexture(), { isPMREMTexture: true })
  cube.mipmaps = [256, 128].map((size) => ({ width: size, height: size }) as never)
  const env = Fn((builder: NodeBuilder) => skyEnvironmentNode(cube, builder))()
  const scene = Object.assign(new Scene(), { environmentNode: env })
  const material = new MeshStandardNodeMaterial({
    color: '#87ceeb',
    transparent: true,
    opacity: 0.3,
    roughness: 0.1,
    ...props,
  })
  material.userData = { isGlass: true, ...userData }
  const builder = (
    renderer.backend as unknown as { createNodeBuilder: (o: Mesh, r: WebGPURenderer) => any }
  ).createNodeBuilder(new Mesh(new BoxGeometry(), material), renderer)
  builder.camera = new PerspectiveCamera()
  builder.scene = scene
  builder.environmentNode = env
  builder.lightsNode = new LightsNode().setLights([new DirectionalLight()])
  builder.build()
  setDaylightRenderer(renderer, false)
  return builder.fragmentShader as string
}
const drawn = (shader: string) =>
  shader.split('\n').find((line) => line.includes('output.color = '))!

/** What the blend of `material` puts on screen of a sky mirrored head-on, from the line it draws. */
function reflectionOnScreen(userData: object, props: MeshStandardMaterialParameters) {
  const color = drawn(glassShader(userData, props))
    .replace(/^\s*output\.color = /, 'return ')
    .replace(/render\.cameraPosition|normalWorld/g, 'vec3f( 0.0, 0.0, 1.0 )')
    // Outdoors, and up close: no fresnel, no far mirror, no light from the room.
    .replace(/render\.nodeUniform\d+/g, '1.0')
    .replace(/node(?:Const|Var)\d+/g, '0.0')
    .replace(/<f32>/g, 'f')
  const { draw } = compileWgsl(
    `fn draw( Output : vec4f, totalSpecular : vec3f ) -> vec4f { ${color} }`,
    {},
  ) as unknown as { draw: (output: number[], specular: number[]) => number[] }
  const premultiplied = props.premultipliedAlpha
  return (alpha: number) => {
    // Three hands the output node the colour as the blend will want it.
    const own = SKY.map((sky) => sky * (premultiplied ? alpha : 1))
    const [lit, dark] = [SKY, [0, 0, 0]].map((specular) => draw([...own, alpha], specular))
    return SKY.map((_, i) => (lit![i]! - dark![i]!) * (premultiplied ? 1 : alpha))
  }
}

describe('the reflection on clear glass', () => {
  test('reaches the screen whole, however clear the pane is', () => {
    // 0.025 is a window from up close, 0.06 a balustrade seen head-on, 0.42 one at a glance.
    for (const alpha of [0.025, 0.06, 0.125, 0.42, 0.9]) {
      const extra = added({ specular: SKY, alpha })
      // Alpha blending: all that the pane sends out, times its alpha.
      for (const [i, sky] of SKY.entries()) expect(alpha * (sky + extra[i]!)).toBeCloseTo(sky, 6)
    }
  })

  test('adds nothing to a closed pane, and goes with one that fades out', () => {
    expect(added({ specular: SKY, alpha: 1 })).toEqual([0, 0, 0])
    let last = 0
    for (const alpha of [0, 0.002, 0.006, 0.012, 0.02]) {
      const shown = alpha * added({ specular: SKY, alpha })[2]!
      expect(shown).toBeGreaterThanOrEqual(last)
      expect(shown).toBeLessThanOrEqual(SKY[2]!)
      last = shown
    }
    expect(0 * added({ specular: SKY, alpha: 0 })[2]!).toBe(0)
  })

  test('keeps the glint of the sun within twice the white of the screen', () => {
    const alpha = 0.06
    const sun = alpha * added({ specular: [900, 800, 700], alpha })[0]!
    expect(sun).toBeGreaterThan(1)
    expect(sun).toBeLessThan(2)
  })

  test('counts both faces of a pane head-on, never more than all of the light', () => {
    expect(faces({ fresnel: 0 })[0]! * 0.04).toBeCloseTo(0.0769, 4)
    for (let fresnel = 0; fresnel <= 1; fresnel += 0.05)
      expect(faces({ fresnel })[0]! * (0.04 + 0.96 * fresnel)).toBeLessThanOrEqual(1 + 1e-6)
  })

  test('is drawn on a balustrade, a tinted pane and a window alike', () => {
    for (const shader of [
      glassShader({}),
      glassShader({}, { color: '#142232' }),
      glassShader({ isOpeningGlass: true }),
      glassShader({ isOpeningGlass: true }, { color: '#142232', opacity: 0.45 }),
    ].map(drawn)) {
      // What the lights left in the specular, by the share that blending takes: 1 - alpha, over alpha.
      expect(shader).toContain('totalSpecular * vec3<f32>(')
      expect(shader).toContain('( 1.0 - Output.w ) / max( Output.w, 0.02 )')
    }
  })

  test('is as strong on premultiplied glass, and gone where that is fully transparent', () => {
    const tinted = { color: '#142232', opacity: 0.45 }
    for (const userData of [{}, { isOpeningGlass: true }])
      for (const props of [{}, tinted]) {
        const straight = reflectionOnScreen(userData, props)
        const premultiplied = reflectionOnScreen(userData, { ...props, premultipliedAlpha: true })
        for (const alpha of [0.01, 0.06, 0.3, 0.9, 1])
          for (const [i, shown] of premultiplied(alpha).entries())
            expect(shown).toBeCloseTo(straight(alpha)[i]!, 9)
        expect(premultiplied(0.06)[2]).toBeGreaterThan(SKY[2]! * 0.94)
        expect(premultiplied(0.06)[2]).toBeLessThan(SKY[2]! * 2)
        expect(premultiplied(0)).toEqual([0, 0, 0])
      }
  })

  test('leaves frosted glass alone: it scatters, and its alpha is no thin one', () => {
    const frosted = { color: '#e8edf0', opacity: 0.6, roughness: 0.6 }
    for (const userData of [{}, { isOpeningGlass: true }])
      expect(drawn(glassShader(userData, frosted))).not.toContain('totalSpecular')
  })
})

describe('the sky that clear glass mirrors', () => {
  const { ultraSkyScale, ultraSkySpread } = daylightUniforms
  afterEach(() => {
    ultraSkyScale.value = 1
    ultraSkySpread.value = 0
  })
  const gain = cpuNode({ near: 'float' }, ({ near }) => vec3(paneSkyGain(near)))
  const lookup = cpuNode({ direction: 'vec3', near: 'float' }, ({ direction, near }) =>
    paneSkyDirection(direction, near),
  )

  test('keeps the brightness of the sky in the picture when Ultra dims its light', () => {
    ultraSkyScale.value = 0.56
    expect(gain({ near: 1 })[0]).toBeCloseTo(1, 12)
    // Far off, the mirror was tuned on the dimmed sky.
    expect(gain({ near: 0 })[0]).toBeCloseTo(0.56, 12)
    ultraSkyScale.value = 3
    expect(gain({ near: 1 })[0]).toBeCloseTo(3, 12)
  })

  test('is looked up above the haze up close in Ultra, and nowhere else', () => {
    const level = [1, 0, 0]
    expect(lookup({ direction: level, near: 1 })).toEqual(level)
    ultraSkySpread.value = 1
    expect(lookup({ direction: level, near: 0 })).toEqual(level)
    expect(lookup({ direction: level, near: 1 })[1]).toBeGreaterThan(0.2)
  })

  test('is for smooth glass: everything else keeps the light of the sky', () => {
    const ramp = 'smoothstep( 22.0, 38.0'
    expect(glassShader({})).toContain(ramp)
    expect(glassShader({}, { roughness: 0.6 })).not.toContain(ramp)
    expect(glassShader({ isGlass: false })).not.toContain(ramp)
  })
})
