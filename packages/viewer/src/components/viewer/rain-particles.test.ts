import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import {
  BoxGeometry,
  Color,
  DepthTexture,
  DoubleSide,
  Group,
  MeshStandardMaterial,
  type Object3D,
  Scene,
  Vector3,
} from 'three'
import { vec3 } from 'three/tsl'
import {
  Mesh,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  PlaneGeometry,
} from 'three/webgpu'
import { StaticRenderScene } from '../../engine/static-render-scene'
import { cpuNode } from '../../lib/daylight/__tests__/node-cpu'
import { coverField, shaders } from '../../lib/daylight/__tests__/rain-shaders'
import { daylightUniforms } from '../../lib/daylight/runtime'
import {
  bindRainCover,
  clearRain,
  rainFinish,
  rainUniforms,
  setRainProgram,
  useRain,
} from '../../lib/daylight/weather-rain'
import { LayerPassIndex } from '../../lib/layer-pass'
import { OVERLAY_LAYER, scenePassLayers, ZONE_LAYER } from '../../lib/layers'
import { setOverlaySceneDepth } from '../../lib/overlay-scene-depth'
import useViewer from '../../store/use-viewer'
import {
  createRainMesh,
  findHeadlights,
  RAIN_STREAKS,
  RainWeather,
  rainColor,
  rainCoverage,
  rainThinning,
} from './rain-particles'
import { RAIN_SPLASHES } from './rain-splashes'
import { SceneAtmosphere, type SceneAtmosphereSource } from './scene-atmosphere'

const { rainWetness } = rainUniforms
beforeEach(clearRain)
afterEach(() => {
  setRainProgram(false)
  bindRainCover(null)
})

describe('rain in the air', () => {
  const build = (textures: number) => {
    const backend = { device: { limits: { maxSampledTexturesPerShaderStage: textures } } }
    const mesh = createRainMesh({ fogRadiance: () => vec3(0.4) }, { backend })
    const { vertexShader, fragmentShader, uniforms } = shaders(mesh, textures)
    return { mesh, vertexShader, fragmentShader, uniforms }
  }

  test('stays with the overlay pass while the static scene replays its frames', () => {
    const scene = new Scene()
    const level = new Group()
    level.userData = { kind: 'level', pascalId: 'L0' }
    level.add(new Mesh(new BoxGeometry(), new MeshStandardMaterial()))
    scene.add(level)
    const index = new LayerPassIndex(scene, [ZONE_LAYER, OVERLAY_LAYER])
    const still = StaticRenderScene.create(true)!
    const nodesRef = {}
    const overlay = () => {
      const roots: Object3D[] = []
      return { ...index.prepare(OVERLAY_LAYER, roots), roots }
    }
    const frame = () => {
      scene.updateMatrixWorld(true)
      const guard = {
        nodesRef,
        geometryRevision: 1,
        hasDirtyNodes: false,
        interactiveBypass: false,
        sectionActive: false,
        walkthroughMode: true,
      }
      const view = { bypass: false, moving: true, walkActive: true, shadowsEnabled: false }
      still.prepare(scene, { ...view, presented: true, hasDirtyHydration: false, guard })
      still.render(scene, () => {}, false)
    }
    try {
      for (let i = 0; i < 12; i++) frame()
      const { mesh } = build(48)
      scene.add(mesh)
      for (let i = 0; i < 12; i++) frame()
      expect(still.getStats().steadyFrames).toBeGreaterThan(0)
      expect(overlay()).toMatchObject({ drawable: false, roots: [] })
      mesh.visible = true
      frame()
      expect(overlay()).toMatchObject({ drawable: true, roots: [mesh] })
    } finally {
      still.dispose()
      index.dispose()
    }
  })

  test('is one draw of at most 17200 quads that no ray, no shadow and no depth meets', () => {
    setRainProgram(true)
    const { mesh } = build(48)
    expect(mesh.geometry.instanceCount).toBe(RAIN_STREAKS + RAIN_SPLASHES)
    expect(mesh.geometry.instanceCount).toBeLessThanOrEqual(17200)
    expect(mesh.geometry.index!.count).toBe(6)
    expect([mesh.castShadow, mesh.material.depthWrite, mesh.visible]).toEqual([false, false, false])
    // Quads must never vanish to backface culling on WebGPU.
    expect(mesh.material.side).toBe(DoubleSide)
  })

  test('compiles beside the frames, and is alone in that', () => {
    const { mesh } = build(48)
    const asked: unknown[] = []
    class Pipelines {
      getForRender(draw: object, promises: Promise<unknown>[] | null = null) {
        asked.push([draw, promises])
      }
    }
    const _pipelines = new Pipelines()
    const other = {}
    const draw = (backend: object) => {
      const renderer = { _pipelines, backend }
      _pipelines.getForRender(other)
      Reflect.apply(mesh.onBeforeRender, mesh, [renderer])
      _pipelines.getForRender(mesh)
      Reflect.apply(mesh.onAfterRender, mesh, [renderer])
      _pipelines.getForRender(other)
      return asked.splice(0)
    }
    // Three waits for a pipeline unless it is given somewhere to put the promise of it.
    for (let i = 0; i < 2; i++)
      expect(draw({ isWebGPUBackend: true })).toEqual([
        [other, null],
        [mesh, []],
        [other, null],
      ])
    expect(draw({})).toEqual([
      [other, null],
      [mesh, null],
      [other, null],
    ])
    expect(Object.keys(_pipelines)).toEqual([])
  })

  test('is drawn after the temporal AA, which would keep a twentieth of a drop', () => {
    setRainProgram(true)
    const { mesh } = build(48)
    expect(mesh.layers.isEnabled(OVERLAY_LAYER)).toBe(true)
    // Nor do the scene pass, its reflectors and the room probes see it.
    expect(mesh.layers.test(scenePassLayers())).toBe(false)
    // Under the handles of the editor.
    expect(mesh.renderOrder).toBeLessThan(0)
  })

  test('is hidden by what stands in front of it, whatever pass drew that', () => {
    setRainProgram(true)
    const depths = [new DepthTexture(4, 4), new DepthTexture(8, 8)]
    try {
      setOverlaySceneDepth(depths[0]!)
      const { mesh, fragmentShader, uniforms } = build(48)
      expect(fragmentShader).toMatch(/var \w+ : texture_depth_2d/)
      expect(fragmentShader).toMatch(/v_rainDepth\.x \/ [^;]*v_rainDepth\.y/)
      const { node } = uniforms.fragment.find(({ type }) => type === 'texture')!
      expect(node.value).toBe(depths[0])
      // The viewer builds its passes again: a new depth, and no compile.
      setOverlaySceneDepth(null)
      setOverlaySceneDepth(depths[1]!)
      expect(node.value).toBe(depths[1])
      expect(mesh.material.version).toBe(0)
      mesh.material.dispose()
      setOverlaySceneDepth(depths[0]!)
      expect(node.value).toBe(depths[1])
    } finally {
      setOverlaySceneDepth(null)
    }
  })

  describe('is lit by what is around it and by nothing else', () => {
    const { emitterExpInv, ultraSkyScale } = daylightUniforms
    const held = [emitterExpInv.value, ultraSkyScale.value]
    afterEach(() => {
      ;[emitterExpInv.value, ultraSkyScale.value] = held as [number, number]
    })
    const color = cpuNode({ sky: 'vec3', lit: 'vec3' }, ({ sky, lit }) => rainColor(sky, lit))
    const cover = cpuNode({ sky: 'vec3', lit: 'vec3' }, ({ sky, lit }) =>
      vec3(rainCoverage(sky, lit)),
    )
    const none = [0, 0, 0]
    const night = [0.008, 0.012, 0.022]

    test('black in the dark, and never brighter than the sky behind it without a lamp', () => {
      expect(color({ sky: none, lit: none })).toEqual(none)
      for (const [sky, exposure] of [
        [night, 1],
        [night, 6],
        [[0.45, 0.55, 0.7], 1],
        [[4.5, 5.5, 7], 0.1],
      ] as const) {
        emitterExpInv.value = 1 / exposure
        for (const [i, c] of color({ sky: [...sky], lit: none }).entries())
          expect(c).toBeLessThanOrEqual(sky[i]! * exposure)
        // It hides little of what is behind it.
        expect(cover({ sky: [...sky], lit: none })[0]).toBeCloseTo(0.45, 6)
      }
    })

    test('in the colour of its lamp, however close that is, and denser the closer', () => {
      const amber = [1, 0.6, 0.3]
      let last = 0.45
      for (const power of [0.05, 0.5, 5, 50]) {
        const drop = color({ sky: none, lit: amber.map((c) => c * power) })
        expect(drop[0]! / drop[2]!).toBeCloseTo(1 / 0.3, 3)
        expect(drop[0]!).toBeLessThan(2.5)
        const covered = cover({ sky: none, lit: amber.map((c) => c * power) })[0]!
        expect(covered).toBeGreaterThan(last)
        expect(covered).toBeLessThanOrEqual(0.95)
        last = covered
      }
    })

    test('and twice as bright by twice the light of a faint lamp', () => {
      const shown = (power: number) => {
        const lamp = { sky: none, lit: [power, power, power] }
        // Over black, and without the veil that a drop has by itself.
        return color(lamp)[0]! * cover(lamp)[0]!
      }
      expect(shown(0.02) / shown(0.01)).toBeCloseTo(2, 1)
    })

    test('and by lightning, which only raises the light of the sky', () => {
      const [dark, veil] = [color({ sky: night, lit: none }), cover({ sky: night, lit: none })]
      ultraSkyScale.value = 30
      expect(color({ sky: night, lit: none })[2]).toBeGreaterThan(dark[2]! * 8)
      expect(cover({ sky: night, lit: none })[0]).toBeGreaterThan(veil[0]! + 0.05)
      // By day the scale is below 1, and that is no flash.
      ultraSkyScale.value = 0.56
      expect(color({ sky: night, lit: none })).toEqual(dark)
    })
  })

  test('finds the headlights beside it, and under a child of the scene', () => {
    const [scene, island, rig] = [new Scene(), new Group(), new Group()]
    rig.name = 'driving-headlights'
    scene.add(island)
    expect(findHeadlights(scene)).toBeNull()
    island.add(rig)
    expect(findHeadlights(scene)).toBe(rig)
    scene.add(rig)
    expect(findHeadlights(scene)).toBe(rig)
  })

  test('keeps a third of a drop that is nine times thinner than its pixels', () => {
    const thin = cpuNode({ width: 'float', drawn: 'float' }, ({ width, drawn }) =>
      vec3(rainThinning(width, drawn)),
    )
    expect(thin({ width: 0.01, drawn: 0.01 })[0]).toBe(1)
    expect(thin({ width: 0.01, drawn: 0.09 })[0]).toBeCloseTo(1 / 3, 6)
  })

  test('hides under rooms always and under slabs where there is a field, before the fragments', () => {
    bindRainCover(coverField())
    setRainProgram(true)
    for (const textures of [48, 16]) {
      const { vertexShader, fragmentShader } = build(textures)
      const fields = vertexShader.match(/var \w+ : texture_3d</g)?.length ?? 0
      expect(fields).toBe(textures === 48 ? 2 : 0)
      expect(vertexShader.match(/textureLoad\( nodeUniform/g)!.length).toBeGreaterThan(5)
      expect(vertexShader).not.toMatch(/: sampler\b/)
      // The fragments read the depth of the scene and nothing else.
      expect(fragmentShader).not.toMatch(/: sampler\b|texture_[^d]/)
      expect(fragmentShader.match(/textureLoad/g)).toHaveLength(1)
    }
  })
})

describe('the rain of a viewer', () => {
  test('costs nothing while dry, compiles once for a rain and once after it, and leaves with Ultra', async () => {
    // The clock of React Three Fiber is deprecated in Three. Nothing else may complain.
    const complaints: unknown[] = []
    const consoles = (['warn', 'error'] as const).map((level) =>
      spyOn(console, level).mockImplementation((...args) => {
        if (!`${args[0]}`.startsWith('THREE.Clock: ')) complaints.push(args)
      }),
    )
    const before = useViewer.getState()
    const [requestAnimationFrame, cancelAnimationFrame] = [() => 0, () => {}]
    const stubs = { requestAnimationFrame, cancelAnimationFrame, IS_REACT_ACT_ENVIRONMENT: true }
    const real = Object.fromEntries(
      Object.keys(stubs).map((key) => [key, Reflect.get(globalThis, key)]),
    )
    Object.assign(globalThis, stubs)
    const source = {
      environmentNode: vec3(1),
      fogRadiance: () => vec3(0.4),
      skyRadiance: () => vec3(0.4),
      sunColor: new Color(1, 1, 1),
      sunDirection: new Vector3(0, 1, 0),
    } as unknown as SceneAtmosphereSource
    const material = new MeshStandardNodeMaterial()
    const wall = new Mesh(new PlaneGeometry(), material)
    // Hidden, and with several materials: those must follow the weather too.
    const merged = [new MeshPhysicalNodeMaterial(), new MeshStandardMaterial()]
    const hidden = new Mesh(new PlaneGeometry(), merged)
    hidden.visible = false
    wall.add(hidden)
    useViewer.setState({ renderQuality: 'ultra', renderContext: 'viewer', weather: 'overcast' })
    const viewer = await create(
      createElement(
        'group',
        null,
        createElement(SceneAtmosphere, { source }),
        createElement(RainWeather),
        createElement('primitive', { object: wall }),
      ),
    )
    const run = (frames: number) => act(async () => viewer.advanceFrames(frames, 1 / 60))
    const air = () => wall.parent!.parent!.getObjectByName('rain')
    try {
      await run(30)
      expect([material.version, rainWetness.value, rainFinish(material)]).toEqual([0, 0, ''])
      expect(air()).toBeUndefined()

      await act(async () => useRain.getState().setLevel(1))
      await run(60)
      // React mounts the drops after the frame that asked for them.
      await run(1)
      expect([material, ...merged].map(({ version }) => version)).toEqual([1, 1, 1])
      expect(rainFinish(material)).toBe('rain:1')
      expect(rainWetness.value).toBeGreaterThan(0.1)
      expect(air()?.visible).toBe(true)

      // It stops: the drops go, the ground stays wet, and nothing compiles again.
      await act(async () => useRain.getState().setLevel(null))
      await run(180)
      expect(air()?.visible).toBe(false)
      expect(rainWetness.value).toBeGreaterThan(0)
      expect(material.version).toBe(1)

      // Once dry it is the material it was, by one compile more. The next rain goes with Ultra.
      await run(600)
      expect([material.version, rainWetness.value, rainFinish(material)]).toEqual([2, 0, ''])
      expect(air()).toBeUndefined()
      await act(async () => useRain.getState().setLevel(1))
      await run(30)
      expect(material.version).toBe(3)
      await act(async () => useViewer.setState({ renderQuality: 'high' }))
      await run(5)
      expect([material.version, rainWetness.value, rainFinish(material)]).toEqual([4, 0, ''])
      expect(air()).toBeUndefined()
      await act(async () => useRain.getState().setLevel(null))
      await act(async () => useRain.getState().setLevel(1))
      await run(30)
      expect([material.version, rainWetness.value]).toEqual([4, 0])
    } finally {
      await act(async () => useRain.getState().setLevel(null))
      await act(async () => viewer.unmount())
      useViewer.setState(before, true)
      Object.assign(globalThis, real)
      for (const console of consoles) console.mockRestore()
    }
    expect(complaints).toEqual([])
  }, 20_000)
})
