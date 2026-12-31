// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  DataTexture,
  DirectionalLight,
  Mesh,
  PerspectiveCamera,
  Scene,
  SpotLight,
  type Texture,
} from 'three'
import {
  Compatibility,
  type Light,
  LightsNode,
  type Material,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  WebGPURenderer,
} from 'three/webgpu'
import { contactShadowFilter } from './daylight/shadow-pcss'
import { applyPomFinish, clearPomFinish, isPomNode, PHYSICAL_MAP_SLOTS } from './pbr-pom'

const makeTexture = (): Texture => {
  const tex = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
  tex.needsUpdate = true
  return tex
}

type PomSlot = 'map' | 'normalMap' | 'roughnessMap' | 'metalnessMap' | 'aoMap'

function pomMaterial(
  slots: PomSlot[],
  material: MeshStandardNodeMaterial = new MeshStandardNodeMaterial({ roughness: 0.6 }),
) {
  for (const slot of slots) material[slot] = makeTexture()
  return material
}

/** Headless WGSL build (no GPU), as in material-hooks.test.ts. */
function buildFragment(
  material: Material,
  { lights = [], shadows = false }: { lights?: Light[]; shadows?: boolean } = {},
): string {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  // Emit the production `textureSampleCompare` path instead of the step() fallback.
  renderer.hasCompatibility = (name: string) => name === Compatibility.TEXTURE_COMPARE
  // Declare an unconstrained WebGPU backend so earlier tests that install daylight hooks do not
  // trigger 16-sampler tier4 packing inside this headless mock.
  Object.assign(renderer.backend, {
    device: { limits: { maxSampledTexturesPerShaderStage: 32 } },
  })
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  renderer.shadowMap.enabled = shadows
  const scene = new Scene()
  for (const light of lights) scene.add(light)
  const mesh = new Mesh(new BoxGeometry(), material)
  mesh.receiveShadow = shadows
  scene.add(mesh)
  const builder = (renderer.backend as any).createNodeBuilder(mesh, renderer)
  builder.camera = new PerspectiveCamera()
  builder.scene = scene
  builder.lightsNode = new LightsNode().setLights(lights)
  builder.build()
  return builder.fragmentShader as string
}

const pomLoops = (wgsl: string) => (wgsl.match(/i < 16; i \+\+/g) ?? []).length

describe('applyPomFinish keepGraphAtZero (Seam A)', () => {
  test('a zero scale keeps the shared graph wired only when asked to', () => {
    const height = makeTexture()
    const plain = pomMaterial(['map', 'normalMap'])
    expect(applyPomFinish(plain, height, 0)).toBe(false)
    expect(plain.colorNode).toBeNull()
    expect(plain.userData.__pomScale).toBeUndefined()

    const born = pomMaterial(['map', 'normalMap'])
    expect(applyPomFinish(born, height, 0, { keepGraphAtZero: true })).toBe(true)
    expect(born.userData.__pomScale).toBe(0)
    expect(born.userData.__pomHeightId).toBe(height.id)
    expect(born.colorNode).not.toBeNull()
    expect(born.normalNode).not.toBeNull()

    // The live scale reuses the exact same shared nodes: no shader shape change.
    const live = pomMaterial(['map', 'normalMap'])
    expect(applyPomFinish(live, height, 0.04)).toBe(true)
    expect(live.colorNode).toBe(born.colorNode)
    expect(live.normalNode).toBe(born.normalNode)
    expect(applyPomFinish(born, height, 0.04, { keepGraphAtZero: true })).toBe(true)
    expect(born.userData.__pomScale).toBe(0.04)
  })

  test('keepGraphAtZero still refuses missing maps, invalid scales and transparency', () => {
    const height = makeTexture()
    const keep = { keepGraphAtZero: true }
    expect(applyPomFinish(pomMaterial(['map']), null, 0, keep)).toBe(false)
    expect(applyPomFinish(pomMaterial(['map']), height, -0.01, keep)).toBe(false)
    expect(applyPomFinish(pomMaterial(['map']), height, Number.NaN, keep)).toBe(false)
    const glass = pomMaterial(['map'], new MeshStandardNodeMaterial({ transparent: true }))
    expect(applyPomFinish(glass, height, 0, keep)).toBe(false)
    expect(glass.colorNode).toBeNull()

    const wired = pomMaterial(['map', 'roughnessMap'])
    expect(applyPomFinish(wired, height, 0, keep)).toBe(true)
    clearPomFinish(wired)
    expect(wired.colorNode).toBeNull()
    expect(wired.roughnessNode).toBeNull()
    expect(wired.userData.__pomScale).toBeUndefined()
  })

  test('a zero-scale material compiles to the very same WGSL as a live one', () => {
    const height = makeTexture()
    const born = pomMaterial(['map', 'normalMap', 'roughnessMap'])
    applyPomFinish(born, height, 0, { keepGraphAtZero: true })
    const live = pomMaterial(['map', 'normalMap', 'roughnessMap'])
    applyPomFinish(live, height, 0.04)
    const bornWgsl = buildFragment(born)
    expect(bornWgsl).toBe(buildFragment(live))
    // The uniform branch is what skips the march at scale 0.
    expect(bornWgsl).toContain('> 0.0005')
    const guard = bornWgsl.indexOf('> 0.0005')
    expect(bornWgsl.indexOf('textureSampleLevel(')).toBeGreaterThan(guard)
    expect(bornWgsl.slice(0, guard)).toContain('dpdx(')
  })
})

describe('fragment WGSL budget: single POM march + loop-based PCSS', () => {
  test('every POM variant marches the height field exactly once (NORMAL sub-build reuses it)', () => {
    const variants: Array<[string, MeshStandardNodeMaterial]> = [
      ['map+normal+rough', pomMaterial(['map', 'normalMap', 'roughnessMap'])],
      ['normal only', pomMaterial(['normalMap'])],
      ['map only', pomMaterial(['map'])],
      ['flat', pomMaterial(['map'], new MeshStandardNodeMaterial({ flatShading: true }))],
      ['all maps', pomMaterial(['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap'])],
      [
        'clearcoat physical',
        pomMaterial(
          ['map', 'normalMap', 'roughnessMap'],
          new MeshPhysicalNodeMaterial({ clearcoat: 1, roughness: 0.4 }),
        ),
      ],
    ]
    const height = makeTexture()
    for (const [name, material] of variants) {
      expect([name, applyPomFinish(material, height, 0.04)]).toEqual([name, true])
      // A light makes every variant consume its normal (otherwise normal-only skips POM).
      const wgsl = buildFragment(material, { lights: [new DirectionalLight()] })
      expect([name, pomLoops(wgsl)]).toEqual([name, 1])
      // One height binding: the normal map samples the shared marched `vec3(uv, height)` var.
      expect([name, (wgsl.match(/textureSampleLevel\(/g) ?? []).length]).toEqual([name, 4])
      // All height reads (including refinement) are guarded, the regular material taps are not.
      const distance = wgsl.match(
        /(\w+) = length\( \( render\.cameraPosition - v_positionWorld \) \)/,
      )?.[1]
      expect(distance).toBeDefined()
      const start = wgsl.indexOf(`if ( ( ${distance} < 15.0 ) ) {`)
      const end = wgsl.indexOf('\n\t}', start)
      expect(start).toBeGreaterThan(0)
      expect(wgsl.slice(0, start)).toContain('dpdx(')
      expect(wgsl.slice(0, start)).toContain('dpdy(')
      const guarded = wgsl.slice(start, end)
      expect(pomLoops(guarded)).toBe(1)
      expect(guarded.match(/textureSampleLevel\(/g)).toHaveLength(4)
      expect(guarded).not.toContain('textureSampleGrad(')
      expect(guarded).not.toMatch(/dpd[xy]\(/)
      expect(wgsl.slice(end)).toContain('textureSampleGrad(')
    }
  })

  test('the map+normal+rough POM fragment stays under the measured single-march budget', () => {
    const material = pomMaterial(['map', 'normalMap', 'roughnessMap'])
    applyPomFinish(material, makeTexture(), 0.04)
    // Two isolated marches measured 18.5 KB; one shared march measures 15.1 KB.
    expect(buildFragment(material).length).toBeLessThan(16 * 1024)
  })

  test('sun + 3 spot PCSS filters emit 2 tap loops per light instead of 14 unrolled taps', () => {
    const sun = new DirectionalLight(0xffffff, 1)
    const lights: Light[] = [sun]
    for (let i = 0; i < 3; i++) lights.push(new SpotLight(0xffffff, 1))
    for (const light of lights) {
      light.castShadow = true
      ;(light.shadow as unknown as { filterNode: unknown }).filterNode = contactShadowFilter
    }
    const shadowed = buildFragment(new MeshStandardNodeMaterial({ roughness: 0.4 }), {
      lights,
      shadows: true,
    })
    const unshadowed = buildFragment(new MeshStandardNodeMaterial({ roughness: 0.4 }), {
      lights,
    })
    // Blocker search + PCF per light, each one loop with one comparison site.
    expect((shadowed.match(/textureSampleCompare\(/g) ?? []).length).toBe(lights.length * 2)
    expect((shadowed.match(/for \( var i : i32 = 0; i < 4; i \+\+ \)/g) ?? []).length).toBe(
      lights.length,
    )
    // Unrolled taps cost 40.9 KB over the unshadowed shader; the loops cost 17.7 KB.
    expect(shadowed.length - unshadowed.length).toBeLessThan(22 * 1024)
  })
})

test('a baked AO channel keeps its original unwrap across a UV0 parallax finish', () => {
  const material = pomMaterial(['map', 'aoMap'])
  material.aoMap!.channel = 2
  applyPomFinish(material, makeTexture(), 0.012)
  expect(material.aoNode).toBeNull()
  material.aoMap!.channel = 0
  applyPomFinish(material, makeTexture(), 0.012)
  expect(material.aoNode).not.toBeNull()
})

test('AO-only repeats survive a resident POM graph with a different height transform', () => {
  const material = pomMaterial(['aoMap'])
  const height = makeTexture()
  material.aoMap!.repeat.set(3, 2)
  applyPomFinish(material, height, 0, { keepGraphAtZero: true })
  expect(material.aoNode).toBeNull()
  height.repeat.copy(material.aoMap!.repeat)
  applyPomFinish(material, height, 0.02)
  expect(material.aoNode).not.toBeNull()
})

test('all physical maps share the main height march and clear without leaking nodes', () => {
  const material = new MeshPhysicalNodeMaterial({
    clearcoat: 1,
    iridescence: 1,
    anisotropy: 0.9,
    sheen: 1,
    transmission: 0.3,
    thickness: 1,
  })
  material.map = makeTexture()
  material.normalMap = makeTexture()
  for (const slot of PHYSICAL_MAP_SLOTS) material[slot] = makeTexture()
  const nodes = [
    'clearcoatNode',
    'clearcoatRoughnessNode',
    'iridescenceNode',
    'iridescenceThicknessNode',
    'anisotropyNode',
    'sheenNode',
    'sheenRoughnessNode',
    'thicknessNode',
  ] as const
  expect(applyPomFinish(material, makeTexture(), 0.024)).toBe(true)
  for (const slot of nodes) expect(isPomNode(material[slot])).toBe(true)
  const fragment = buildFragment(material, { lights: [new DirectionalLight()] })
  expect(pomLoops(fragment)).toBe(1)
  expect(fragment.match(/textureSampleGrad\(/g)?.length).toBe(10)
  clearPomFinish(material)
  for (const slot of nodes) expect(isPomNode(material[slot])).toBe(false)
  expect(material.iridescenceNode).not.toBeNull()
  expect(material.sheenRoughnessNode).not.toBeNull()
  expect(pomLoops(buildFragment(material, { lights: [new DirectionalLight()] }))).toBe(0)
})

test('POM tapers the effective scale at the silhouette before entering the march', () => {
  const material = pomMaterial(['map', 'normalMap', 'roughnessMap'])
  applyPomFinish(material, makeTexture(), 0.025)
  const wgsl = buildFragment(material, { lights: [new DirectionalLight()] })
  const guard = wgsl.indexOf('> 0.0005')
  const before = wgsl.slice(0, guard)
  expect(before).toContain('smoothstep( 10.0, 15.0,')
  expect(before).toContain('* smoothstep( 0.08, 0.32,')
  expect(wgsl.slice(guard)).toMatch(/max\( nodeVar\d+, 0\.18 \)/)
  expect(pomLoops(wgsl)).toBe(1)
})

test('far roughness filters both physical lobes without extra maps or a second march', () => {
  const material = new MeshPhysicalNodeMaterial({
    roughness: 0.08,
    clearcoat: 1,
    clearcoatRoughness: 0.04,
    anisotropy: 0.8,
    iridescence: 1,
    map: makeTexture(),
    roughnessMap: makeTexture(),
    clearcoatRoughnessMap: makeTexture(),
  })
  applyPomFinish(material, makeTexture(), 0.02)
  const fragment = buildFragment(material, { lights: [new DirectionalLight()] })
  expect(fragment.match(/textureSampleGrad\(/g)).toHaveLength(3)
  // Three r187 binds a DFG lookup alongside albedo, roughness, coat and height.
  expect(fragment.match(/: texture_2d<f32>/g)).toHaveLength(5)
  expect(fragment.match(/: sampler;/g)).toHaveLength(5)
  expect(pomLoops(fragment)).toBe(1)
  for (const lobe of ['Roughness', 'ClearcoatRoughness']) {
    const line = fragment.split('\n').find((line) => line.trimStart().startsWith(`${lobe} =`))
    expect(line).toContain('mix(')
    expect(line).toContain(', 0.18 )')
  }
})
