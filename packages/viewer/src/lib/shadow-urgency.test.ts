import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNodeId,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import {
  Box3,
  BoxGeometry,
  type Camera,
  Color,
  DirectionalLight,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  PerspectiveCamera,
  PointLight,
  Scene,
  type SpotLight,
  Sprite,
  Vector3,
} from 'three'
import { ActiveRoomShadowLamps } from '../components/viewer/room-shadow-lamps'
import { ShadowBoundsPass } from '../components/viewer/shadow-bounds-fit'
import {
  getStationaryFrames,
  isCameraMoving,
  resetViewMotion,
  updateViewMotion,
  VIEW_SETTLE_FRAMES,
  willDrawMoving,
} from '../engine/view-motion'
import {
  createLinkedAuthoring,
  publishLinkedShadow,
  restLinkedAuthoring,
  trackLinkedAuthoring,
} from '../systems/level/linked-authoring-inputs'
import { daylightRooms } from './daylight/rooms'
import { POOLED_LIGHT_LAYER } from './layers'
import { advanceSceneCensus, readSceneCensus, requireSceneCensus } from './scene-census'
import { renderWithSceneMatrices } from './scene-matrices'
import {
  readShadowCacheStats,
  requestShadowUpdate,
  resetShadowCacheStatsForTests,
  SHADOW_SETTLE_FRAMES,
  withCompilerShadowSource,
} from './shadow-cache'
import {
  isDerivedCasterChange,
  isDerivedGeometryChange,
  markDerivedGeometryRevision,
  resolveShadowRequest,
} from './shadow-urgency'
import { storeyUrgency, withStorey } from './storey-urgency'
import { acquireLod0Lock } from './visual-lod'

beforeEach(resetViewMotion)
afterEach(resetViewMotion)

function caster(x = 0) {
  const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  mesh.castShadow = true
  mesh.position.x = x
  return mesh
}

/** A settled, cached sun map. Each frame answers whether the map was drawn. */
function cachedSun() {
  const scene = new Scene()
  const sun = new DirectionalLight(0xffffff, 1)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  sun.position.set(10, 20, 10)
  const mesh = caster()
  const building = new Group().add(mesh, caster(3))
  scene.add(sun, sun.target, building)
  const eye = new PerspectiveCamera()
  const still = () => {
    updateViewMotion(eye)
    return renderWithSceneMatrices(scene, () => {
      const drew = sun.shadow.needsUpdate
      sun.shadow.needsUpdate = false
      return drew
    })
  }
  const moving = () => {
    eye.position.x += 0.1
    return still()
  }
  for (let i = 0; i <= SHADOW_SETTLE_FRAMES; i++) still()
  resetShadowCacheStatsForTests()
  return { scene, sun, building, mesh, eye, still, moving }
}

describe('view motion', () => {
  test('a first view is settled, a move unsettles it, and two unmoved draws settle it again', () => {
    const eye = new PerspectiveCamera()
    expect(getStationaryFrames()).toBe(Number.POSITIVE_INFINITY)
    updateViewMotion(eye)
    expect(isCameraMoving()).toBe(false)
    eye.position.x = 1
    updateViewMotion(eye)
    expect(getStationaryFrames()).toBe(0)
    updateViewMotion(eye)
    expect(isCameraMoving()).toBe(true)
    updateViewMotion(eye)
    expect(getStationaryFrames()).toBe(VIEW_SETTLE_FRAMES)
    expect(isCameraMoving()).toBe(false)
  })

  test('a zoom counts as motion, noise does not, and a slow glide adds up to a move', () => {
    const eye = new PerspectiveCamera()
    updateViewMotion(eye)
    eye.fov = 30
    eye.updateProjectionMatrix()
    updateViewMotion(eye)
    expect(getStationaryFrames()).toBe(0)
    for (let i = 0; i < 3; i++) updateViewMotion(eye)
    eye.position.x += 4e-6
    updateViewMotion(eye)
    expect(getStationaryFrames()).toBe(4)
    for (let i = 0; i < 2; i++) {
      eye.position.x += 4e-6
      updateViewMotion(eye)
    }
    expect(getStationaryFrames()).toBe(0)
  })

  test('systems that run before the draw predict its answer on every frame', () => {
    const eye = new PerspectiveCamera()
    updateViewMotion(eye)
    for (const step of [0, 1, 1, 0, 0, 0, 1, 0, 0]) {
      eye.position.x += step
      const predicted = willDrawMoving(eye)
      updateViewMotion(eye)
      expect(isCameraMoving()).toBe(predicted)
    }
  })
})

describe('request classification', () => {
  test('untagged and edit requests draw now, catch-up work waits, a lost map never waits', () => {
    expect(resolveShadowRequest()).toEqual({ reason: 'edit', urgency: 'authoring' })
    expect(resolveShadowRequest('pose').urgency).toBe('authoring')
    expect(resolveShadowRequest('hydration')).toEqual({ reason: 'geometry', urgency: 'derived' })
    expect(resolveShadowRequest('tier')).toEqual({ reason: 'visibility', urgency: 'derived' })
    expect(resolveShadowRequest('linked-publish', 'derived').urgency).toBe('derived')
    for (const tag of ['initial', 'resource', 'retry'] as const)
      expect(resolveShadowRequest(tag, 'derived').urgency).toBe('required')
  })

  test('casters that come, go or hide can wait; moved or reshaped ones cannot', () => {
    expect(isDerivedCasterChange(new Set(['visibility', 'material']))).toBe(true)
    expect(isDerivedCasterChange(new Set(['added', 'geometry']))).toBe(true)
    expect(isDerivedCasterChange(new Set(['geometry']))).toBe(false)
    expect(isDerivedCasterChange(new Set(['visibility', 'pose']))).toBe(false)
  })

  test('one unmarked geometry revision makes the whole span an edit', () => {
    markDerivedGeometryRevision(90_001)
    markDerivedGeometryRevision(90_003)
    expect(isDerivedGeometryChange(90_000, 90_001)).toBe(true)
    expect(isDerivedGeometryChange(90_000, 90_003)).toBe(false)
    expect(isDerivedGeometryChange(undefined, 90_001)).toBe(false)
  })
})

describe('shadow maps in motion', () => {
  test('derived work draws nothing while the camera moves, then one map at the second still draw', () => {
    const { still, moving } = cachedSun()
    for (let i = 0; i < 20; i++) {
      requestShadowUpdate('tier')
      requestShadowUpdate('material', 'derived')
      expect(moving()).toBe(false)
    }
    expect(readShadowCacheStats()).toMatchObject({ invalidations: 0, deferrals: 1 })
    expect([still(), still(), still(), still()]).toEqual([false, true, false, false])
  })

  test('hidden casters wait for the still view and are not lost', () => {
    const { mesh, still, moving } = cachedSun()
    moving()
    mesh.visible = false
    expect([moving(), moving()]).toEqual([false, false])
    expect([still(), still(), still()]).toEqual([false, true, false])
  })

  test('an edit draws in motion, also when derived work was already waiting', () => {
    const { moving } = cachedSun()
    moving()
    requestShadowUpdate('tier')
    expect(moving()).toBe(false)
    requestShadowUpdate('edit')
    expect(moving()).toBe(true)
    expect(moving()).toBe(false)
  })

  test('a moved caster draws in motion without any request', () => {
    const { mesh, moving } = cachedSun()
    moving()
    mesh.position.y = 2
    expect(moving()).toBe(true)
  })

  test('a turning sun and a lost map draw in motion', () => {
    const { sun, moving } = cachedSun()
    moving()
    sun.position.set(-10, 20, 10)
    expect(moving()).toBe(true)
    requestShadowUpdate('resource', 'derived')
    expect(moving()).toBe(true)
  })

  test('a car on the move draws the lamps it passes, and the one it has just left', () => {
    const { scene, sun, eye } = cachedSun()
    const lamps = [0, 30].map((x) => {
      const lamp = new PointLight(0xffffff, 1, 8)
      lamp.position.set(x, 4, 0)
      lamp.castShadow = true
      lamp.shadow.autoUpdate = false
      return lamp
    })
    scene.add(...lamps)
    const lights = [sun, ...lamps]
    const frame = (step: number) => {
      eye.position.x += step
      updateViewMotion(eye)
      return renderWithSceneMatrices(scene, () =>
        lights.flatMap(({ shadow }, i) => {
          if (!shadow.needsUpdate) return []
          shadow.needsUpdate = false
          return [i]
        }),
      )
    }
    const drive = (x: number) => {
      const car = new Box3().setFromCenterAndSize(new Vector3(x, 1, 0), new Vector3(4, 2, 4))
      requestShadowUpdate('pose', 'near', car)
      return frame(0.1)
    }
    for (let i = 0; i < 4; i++) frame(0)
    frame(0.1)
    drive(0)
    expect([2, 15, 15.5, 30, 45, 46].map(drive)).toEqual([[0, 1], [0, 1], [0], [0, 2], [0, 2], [0]])
    expect([0, 0, 0].flatMap(frame)).toEqual([1, 2])
  })

  test('a map that never drew does not wait', () => {
    const { scene, eye, moving } = cachedSun()
    moving()
    const lamp = new DirectionalLight(0xffffff, 1)
    lamp.castShadow = true
    lamp.shadow.autoUpdate = false
    lamp.position.set(-5, 9, 2)
    scene.add(lamp, lamp.target)
    eye.position.x += 0.1
    updateViewMotion(eye)
    expect(renderWithSceneMatrices(scene, () => lamp.shadow.needsUpdate)).toBe(true)
  })
})

describe('shadow cameras in motion', () => {
  test('lit lamp slots keep their lamp and map until the view rests', async () => {
    const lamp = (x: number, intensity = 10) => ({
      position: new Vector3(x, 3, 0),
      color: new Color('#ffd9a0'),
      range: 9,
      intensity,
      on: true,
    })
    const near = lamp(0)
    const rooms = daylightRooms.rooms
    daylightRooms.rooms = [
      { levelIndex: 0, lamps: [near, lamp(5), lamp(10), lamp(60, 20)] },
    ] as typeof rooms
    const enclosed = spyOn(daylightRooms, 'isEnclosedAt').mockReturnValue({ room: 0, inside: true })
    let camera!: Camera
    const renderer = await create(
      createElement(ActiveRoomShadowLamps, {
        enabled: true,
        casters: { current: 0 },
        fallback: { current: [] },
      }),
      {
        onCreated: (state) => {
          camera = state.camera
        },
        gl: {
          antialias: false,
          backend: {
            isWebGPUBackend: true,
            device: {
              limits: { maxSampledTexturesPerShaderStage: 32, maxSamplersPerShaderStage: 16 },
            },
          },
        },
      } as Parameters<typeof create>[1],
    )
    const spots = () =>
      renderer.scene.findAllByType('SpotLight').map((light) => light.instance as SpotLight)
    const xs = () => spots().map((spot) => spot.position.x)
    const draw = async (x: number) => {
      camera.position.set(x, 1.5, 0)
      await renderer.advanceFrames(1, 0.016)
      updateViewMotion(camera)
    }
    try {
      await draw(0)
      expect(xs()).toEqual([0, 5, 10])
      for (const x of [30, 58, 60]) {
        await draw(x)
        expect(xs()).toEqual([0, 5, 10])
      }
      // Switching a held lamp off is an edit: its slot moves on at once.
      near.on = false
      await draw(61)
      expect(xs()).toEqual([60, 5, 10])
      near.on = true
      near.intensity = 1000
      await draw(0)
      expect(xs()).toEqual([60, 5, 10])
      await draw(0)
      expect(xs()).toEqual([60, 5, 10])
      await draw(0)
      expect(xs()).toContain(0)
    } finally {
      enclosed.mockRestore()
      daylightRooms.rooms = rooms
      await renderer.unmount()
    }
  })

  test('the building box is measured in slices and only complete at the end', () => {
    const scene = new Scene()
    const building = new Group()
    const count = 1000
    for (let i = 0; i < count; i++) building.add(caster(i))
    scene.add(building)
    scene.updateMatrixWorld(true)
    sceneRegistry.nodes.set('building_slice-test', building)
    try {
      const pass = new ShadowBoundsPass()
      pass.begin(false)
      let slices = 0
      while (pass.running) {
        pass.advance(scene, 0)
        slices++
      }
      expect(slices).toBeGreaterThan(1)
      expect(pass.waiting).toBe(true)
      expect([pass.box.min.x, pass.box.max.x]).toEqual([-0.5, count - 0.5])
    } finally {
      sceneRegistry.nodes.delete('building_slice-test')
    }
  })
})

describe('linked publications', () => {
  const nodes = { a: 1 }

  /** Whether a publication made while the camera moves draws the map. */
  function publishInMotion(state: ReturnType<typeof createLinkedAuthoring>, settled = true) {
    const { moving } = cachedSun()
    moving()
    publishLinkedShadow(state, settled)
    return moving()
  }

  test('loading and republishing unchanged inputs wait; an edit draws', () => {
    const state = createLinkedAuthoring()
    trackLinkedAuthoring(state, [{}, 'stacked'])
    trackLinkedAuthoring(state, [nodes, 'stacked'])
    expect(publishInMotion(state)).toBe(false)
    trackLinkedAuthoring(state, [nodes, 'stacked'])
    expect(publishInMotion(state)).toBe(false)
    trackLinkedAuthoring(state, [nodes, 'exploded'])
    expect(publishInMotion(state)).toBe(true)
    expect(publishInMotion(state)).toBe(false)
  })

  test('an edit stays urgent through later syncs until all of it is published', () => {
    const state = createLinkedAuthoring()
    trackLinkedAuthoring(state, [nodes])
    const edited = { a: 2 }
    trackLinkedAuthoring(state, [edited])
    trackLinkedAuthoring(state, [edited])
    restLinkedAuthoring(state)
    expect(publishInMotion(state, false)).toBe(true)
    expect(publishInMotion(state, true)).toBe(true)
    expect(publishInMotion(state)).toBe(false)
  })
})

describe('scene census', () => {
  const pooledLight = () => {
    const light = new PointLight()
    light.layers.enable(POOLED_LIGHT_LAYER)
    return light
  }

  test('a ready static render answers with its own counts and no traversal', () => {
    const scene = new Scene()
    scene.add(caster())
    const census = { meshes: 1700, lines: 3, sprites: 2, lights: 1 }
    Object.assign(scene.userData, { __staticRenderReady: true, __staticRenderCensus: census })
    const children = scene.children
    let walked = false
    Object.defineProperty(scene, 'children', {
      get: () => {
        walked = true
        return children
      },
    })
    advanceSceneCensus(scene)
    expect(readSceneCensus(scene)).toEqual(census)
    expect(requireSceneCensus(scene)).toEqual(census)
    expect(walked).toBe(false)
    scene.userData.__staticRenderReady = false
    expect(requireSceneCensus(scene).meshes).toBe(1)
  })

  test('counts what the renderer walks: hidden subtrees and pooled lights are left out', () => {
    const scene = new Scene()
    const hidden = new Group().add(caster())
    hidden.visible = false
    scene.add(new Group().add(caster(), caster()), hidden, new Sprite())
    scene.add(new PointLight(), pooledLight())
    expect(requireSceneCensus(scene)).toEqual({ meshes: 2, lines: 0, sprites: 1, lights: 1 })
  })

  test('a sliced count shows the previous result until it is complete', () => {
    const now = spyOn(performance, 'now').mockReturnValue(10_000)
    try {
      const scene = new Scene()
      const wing: Object3D = new Group()
      for (let i = 0; i < 500; i++) wing.add(caster())
      scene.add(wing)
      const finish = () => {
        let slices = 0
        const before = readSceneCensus(scene)
        while (readSceneCensus(scene) === before) {
          advanceSceneCensus(scene, 0)
          slices++
        }
        return slices
      }
      expect(readSceneCensus(scene)).toBeNull()
      expect(finish()).toBeGreaterThan(1)
      expect(readSceneCensus(scene)?.meshes).toBe(500)
      scene.add(caster())
      advanceSceneCensus(scene, 0)
      expect(readSceneCensus(scene)?.meshes).toBe(500)
      now.mockReturnValue(12_000)
      expect(finish()).toBeGreaterThan(1)
      expect(readSceneCensus(scene)?.meshes).toBe(501)
    } finally {
      now.mockRestore()
    }
  })
})

describe('compiler presentation', () => {
  beforeEach(() => useScene.setState({ dirtyNodes: new Set() }))

  const setVisibility = () =>
    withCompilerShadowSource('presentation', () => requestShadowUpdate(undefined, storeyUrgency()))

  test('a storey shown by the view waits for the still view, then draws one map', () => {
    const { still, moving } = cachedSun()
    moving()
    for (let i = 0; i < 5; i++) {
      withStorey(setVisibility)
      expect(moving()).toBe(false)
    }
    expect([still(), still(), still()]).toEqual([false, true, false])
    // At rest it does not wait at all.
    withStorey(setVisibility)
    expect([still(), still()]).toEqual([true, false])
  })

  test('previews and overrides draw in motion, also as they end with empty live stores', () => {
    const { moving } = cachedSun()
    moving()
    expect(useLiveTransforms.getState().transforms.size).toBe(0)
    setVisibility()
    expect(moving()).toBe(true)
    expect(() =>
      withStorey(() => {
        throw new Error('listener')
      }),
    ).toThrow()
    expect(storeyUrgency()).toBeUndefined()
  })

  test('a storey changed during a drag, an override, an open edit or a capture draws in motion', async () => {
    const { moving } = cachedSun()
    moving()
    const during = (start: () => void, stop: () => void) => {
      start()
      try {
        withStorey(setVisibility)
        expect(moving()).toBe(true)
      } finally {
        stop()
      }
      withStorey(setVisibility)
      expect(moving()).toBe(false)
    }
    const id = 'item_live' as AnyNodeId
    during(
      () => useLiveTransforms.getState().set(id, { position: [0, 0, 0], rotation: 0 }),
      () => useLiveTransforms.getState().clear(id),
    )
    during(
      () => useLiveNodeOverrides.getState().set(id, { visible: false }),
      () => useLiveNodeOverrides.getState().clear(id),
    )
    const { dirtyNodes } = useScene.getState()
    during(
      () => useScene.setState({ dirtyNodes: new Set([id]) }),
      () => useScene.setState({ dirtyNodes }),
    )
    const release = await acquireLod0Lock()
    during(() => {}, release)
  })
})
