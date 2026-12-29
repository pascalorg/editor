// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { describe, expect, test } from 'bun:test'
import {
  itemClipRegistry,
  setItemAnimationActive,
  useLiveNodeOverrides,
  useLiveTransforms,
} from '@pascal-app/core'
import {
  BackSide,
  Box3,
  BoxGeometry,
  Color,
  DoubleSide,
  Group,
  Matrix4,
  Mesh,
  PerspectiveCamera,
  Quaternion,
  Scene,
  Texture,
  Vector3,
} from 'three'
import { select, vec3, vec4 } from 'three/tsl'
import { MeshStandardNodeMaterial, type Node, RenderTarget } from 'three/webgpu'
import useViewer from '../../store/use-viewer'
import { LayerPassIndex } from '../layer-pass'
import { SCENE_LAYER } from '../layers'
import { buildFragment } from './__tests__/node-cpu'
import { daylightMaterialProgramKey } from './material-hooks'
import { daylightRooms } from './rooms'
import { setActiveDaylightAtmosphere } from './runtime'
import { waterSurfaceOver } from './underwater-volume'
import { createWaterReflectorMaterial } from './water-reflector'

function findReflectorBase(root: unknown): {
  resolutionScale: number
  updateBefore: (frame: unknown) => unknown
  getRenderTarget: (camera: unknown) => { addEventListener: (ev: string, cb: () => void) => void }
} | null {
  const seen = new Set<unknown>()
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue
    seen.add(cur)
    const obj = cur as Record<string, unknown>
    if (
      obj.reflector &&
      typeof obj.reflector === 'object' &&
      typeof (obj.reflector as { updateBefore?: unknown }).updateBefore === 'function'
    ) {
      return obj.reflector as any
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') stack.push(val)
    }
  }
  return null
}

describe('water-reflector', () => {
  test('orients detached world-up reflector target under rotated + non-uniformly scaled ancestors', () => {
    const source = new MeshStandardNodeMaterial({
      name: 'water',
      color: new Color('#22a6b8'),
      transparent: true,
      opacity: 0.72,
      roughness: 0.03,
      metalness: 0,
    })
    const glass = new MeshStandardNodeMaterial({
      name: 'glass',
      transparent: true,
      opacity: 0.24,
      roughness: 0.03,
      metalness: 0,
    })
    glass.userData.isGlass = true

    const gltfRoot = new Group()
    gltfRoot.scale.set(2, 1, 1)
    const mesh = new Mesh(new BoxGeometry(14, 0.2, 14.5), source)
    mesh.rotation.set(0.25, 0, Math.PI / 4)
    gltfRoot.add(mesh)
    gltfRoot.updateMatrixWorld(true)

    const expectedBox = new Box3().setFromObject(mesh)
    const attached = createWaterReflectorMaterial({
      source,
      mesh,
      topLocalY: 0.1,
    })

    expect(attached.material).not.toBe(source)
    expect(attached.material.userData.isWaterReflector).toBe(true)
    expect(attached.material.userData.noRooms).toBe(true)
    expect(attached.material.envMapIntensity).toBe(0)
    expect(attached.material.depthWrite).toBe(false)
    expect(attached.target.parent).toBeNull()
    expect(attached.target.matrixAutoUpdate).toBe(false)

    const rot = new Matrix4().extractRotation(attached.target.matrixWorld)
    const worldQuat = new Quaternion().setFromRotationMatrix(rot)
    const worldNormal = new Vector3(0, 0, 1).applyQuaternion(worldQuat)
    expect(worldNormal.x).toBeCloseTo(0, 5)
    expect(worldNormal.y).toBeCloseTo(1, 5)
    expect(worldNormal.z).toBeCloseTo(0, 5)
    expect(attached.target.position.y).toBeCloseTo(expectedBox.max.y, 4)

    // Program cache key stays isolated from dielectric interior glass even with identical roughness/metalness
    expect(daylightMaterialProgramKey(attached.material as any)).not.toBe(
      daylightMaterialProgramKey(glass as any),
    )

    attached.dispose()
    setActiveDaylightAtmosphere(null)
    attached.dispose()
  })

  test('recovers failed draws and reuses a completed reflection across temporal jitter', () => {
    const source = new MeshStandardNodeMaterial({
      transparent: true,
      opacity: 0.72,
      roughness: 0.03,
      metalness: 0,
    })
    const mesh = new Mesh(new BoxGeometry(10, 0.2, 10), source)
    const attached = createWaterReflectorMaterial({ source, mesh, topLocalY: 0.1 })

    const baseReflector = findReflectorBase(attached.material.emissiveNode)
    expect(baseReflector).not.toBeNull()

    const scene = new Scene()
    scene.name = 'VillaScene'
    const cam = new PerspectiveCamera(50, 1.6, 0.1, 100)
    cam.position.set(0, 5, 10)
    cam.lookAt(0, 0, 0)
    cam.updateMatrixWorld()
    cam.layers.enableAll()
    expect(cam.layers.isEnabled(SCENE_LAYER)).toBe(true)

    const sentinelRT = new RenderTarget(4, 4)
    const sentinelMRT = { sentinel: 'mrt' }
    let currentRT: unknown = sentinelRT
    let currentMRT: unknown = sentinelMRT
    let clearColor = new Color(0x112233)
    let clearAlpha = 0.75
    let shouldThrow = true
    let renderCalls = 0
    const mockRenderer = {
      toneMappingExposure: 1,
      coordinateSystem: 2001,
      autoClear: false,
      getDrawingBufferSize: (out: { set: (w: number, h: number) => void }) => out.set(640, 360),
      getRenderTarget: () => currentRT,
      setRenderTarget: (rt: unknown) => {
        currentRT = rt
      },
      getMRT: () => currentMRT,
      setMRT: (mrt: unknown) => {
        currentMRT = mrt
      },
      getClearColor: (out: Color) => out.copy(clearColor),
      getClearAlpha: () => clearAlpha,
      setClearColor: (c: Color | number, a?: number) => {
        clearColor = typeof c === 'number' ? new Color(c) : c.clone()
        if (a !== undefined) clearAlpha = a
      },
      clear: () => {},
      render: () => {
        renderCalls++
        if (shouldThrow) throw new Error('simulated nested reflector error')
      },
    }

    const rt = baseReflector!.getRenderTarget(cam)
    let disposeCount = 0
    rt.addEventListener('dispose', () => {
      disposeCount++
    })

    // First draw throws inside renderer.render; renderer state & guard must recover completely.
    expect(() =>
      baseReflector!.updateBefore({
        scene,
        camera: cam,
        renderer: mockRenderer,
        material: attached.material,
      }),
    ).not.toThrow()
    expect(renderCalls).toBe(1)
    expect(currentRT).toBe(sentinelRT)
    expect(currentMRT).toBe(sentinelMRT)
    expect(mockRenderer.autoClear).toBe(false)
    expect(attached.material.visible).toBe(true)
    expect(scene.name).toBe('VillaScene')
    expect(clearAlpha).toBeCloseTo(0.75, 5)

    // Subsequent draw MUST execute normally (recursion guard `_inReflector` was cleared).
    shouldThrow = false
    baseReflector!.updateBefore({
      scene,
      camera: cam,
      renderer: mockRenderer,
      material: attached.material,
    })
    expect(renderCalls).toBe(2)
    const update = (frameId: number) =>
      baseReflector!.updateBefore({
        scene,
        camera: cam,
        renderer: mockRenderer,
        material: attached.material,
        frameId,
      })
    for (let frame = 1; frame <= 8; frame++) {
      cam.setViewOffset(640, 400, frame / 10, -frame / 20, 640, 400)
      update(frame)
    }
    // setViewOffset changes the lens aspect only if the viewport aspect changes.
    expect(renderCalls).toBe(2)
    cam.zoom = 2
    cam.updateProjectionMatrix()
    update(9)
    expect(renderCalls).toBe(3)
    // Registering idle clips for GLB export must NOT force stationary mirror captures.
    itemClipRegistry.set('reflector-test', [])
    try {
      for (let i = 10; i <= 19; i++) update(i)
      expect(renderCalls).toBe(3)
    } finally {
      itemClipRegistry.delete('reflector-test')
    }
    // Actively playing clip animations DO refresh every 5 frames, then capture the resting pose once stopped.
    setItemAnimationActive('reflector-test', true)
    try {
      for (let i = 10; i <= 20; i++) update(i)
      expect(renderCalls).toBe(6)
    } finally {
      setItemAnimationActive('reflector-test', false)
    }

    update(21) // final pose after the clip ended
    update(22) // settled at rest — reuses final pose
    expect(renderCalls).toBe(7)
    mockRenderer.toneMappingExposure += 1e-10
    update(23)
    expect(renderCalls).toBe(7)
    let frameId = 23
    for (const change of [
      () => {
        mockRenderer.toneMappingExposure++
      },
      () => {
        scene.environment = new Texture()
      },
      () => {
        scene.environment!.needsUpdate = true
      },
    ]) {
      const previous = renderCalls
      change()
      update(++frameId)
      update(++frameId)
      expect(renderCalls).toBe(previous + 1)
    }
    const beforeGI = renderCalls
    const oldBlend = daylightRooms.gi.blend.value
    const oldRevision = daylightRooms.lightingRevision
    Object.defineProperty(daylightRooms, 'dataVersion', {
      configurable: true,
      value: daylightRooms.dataVersion + 1,
    })
    try {
      daylightRooms.gi.blend.value = 0.5
      update(++frameId)
      expect(renderCalls).toBe(beforeGI)
      daylightRooms.lightingRevision++
      update(++frameId)
      expect(renderCalls).toBe(beforeGI + 1)
      daylightRooms.gi.blend.value = 1
      update(++frameId)
      update(++frameId)
      expect(renderCalls).toBe(beforeGI + 2)
    } finally {
      daylightRooms.gi.blend.value = oldBlend
      daylightRooms.lightingRevision = oldRevision
      Reflect.deleteProperty(daylightRooms, 'dataVersion')
    }
    const beforeDrag = renderCalls
    try {
      useLiveNodeOverrides.getState().set('test-reflector', { height: 2 })
      update(++frameId)
      update(++frameId)
      useLiveNodeOverrides.getState().clear('test-reflector')
      useLiveTransforms.getState().set('test-reflector', { position: [1, 0, 1], rotation: 1 })
      update(++frameId)
      update(++frameId)
    } finally {
      useLiveNodeOverrides.getState().clear('test-reflector')
      useLiveTransforms.getState().clear('test-reflector')
    }
    update(++frameId)
    update(++frameId)
    expect(renderCalls).toBe(beforeDrag + 5)

    // A gentle pan can reuse three frames. The first still frame must use the final pose.
    mockRenderer.toneMappingExposure++
    update(++frameId)
    const beforePan = renderCalls
    for (let i = 0; i < 9; i++) {
      mockRenderer.toneMappingExposure += 1e-10
      cam.position.x += 0.01
      cam.updateMatrixWorld()
      update(++frameId)
    }
    expect(renderCalls).toBe(beforePan + 2)
    update(++frameId)
    expect(renderCalls).toBe(beforePan + 3)

    // Models that change their detail on the way wait for the end of the pan.
    mockRenderer.toneMappingExposure++
    update(++frameId)
    const beforeSwap = renderCalls
    const swapped = new Group().add(new Mesh())
    const index = new LayerPassIndex(scene, [])
    for (let i = 0; i < 3; i++) {
      cam.position.x += 0.01
      cam.updateMatrixWorld()
      scene.add(swapped)
      scene.remove(swapped)
      update(++frameId)
    }
    expect(renderCalls).toBe(beforeSwap)
    update(++frameId)
    expect(renderCalls).toBe(beforeSwap + 1)
    scene.add(swapped)
    update(++frameId)
    update(++frameId)
    expect(renderCalls).toBe(beforeSwap + 2)
    index.dispose()

    // A large camera move and an edit during a small pan both bypass the cadence limit.
    const beforeMove = renderCalls
    cam.position.z += 4
    cam.updateMatrixWorld()
    update(++frameId)
    expect(renderCalls).toBe(beforeMove + 1)
    cam.position.x += 0.01
    cam.updateMatrixWorld()
    mockRenderer.toneMappingExposure++
    update(++frameId)
    expect(renderCalls).toBe(beforeMove + 2)

    // Switching quality at rest resizes the same reflector and captures once.
    const savedQuality = useViewer.getState().renderQualityChoice
    try {
      useViewer.getState().setRenderQuality('high')
      update(++frameId)
      const beforeResize = renderCalls
      useViewer.getState().setRenderQuality('ultra')
      update(++frameId)
      update(++frameId)
      expect(baseReflector!.resolutionScale).toBe(0.75)
      expect(renderCalls).toBe(beforeResize + 1)
      useViewer.getState().setRenderQuality('high')
      update(++frameId)
      expect(baseReflector!.resolutionScale).toBe(0.5)
      expect(renderCalls).toBe(beforeResize + 2)
    } finally {
      useViewer.getState().setRenderQuality(savedQuality)
    }

    // Switching weather or levelMode while stationary recaptures once and settles back to 0 captures.
    const savedWeather = useViewer.getState().weather
    const savedLevelMode = useViewer.getState().levelMode
    try {
      update(++frameId)
      const beforeEnvChange = renderCalls
      useViewer.getState().setWeather('overcast')
      update(++frameId)
      update(++frameId)
      update(++frameId)
      expect(renderCalls).toBe(beforeEnvChange + 1)

      useViewer.getState().setLevelMode('solo')
      update(++frameId)
      update(++frameId)
      update(++frameId)
      expect(renderCalls).toBe(beforeEnvChange + 2)
    } finally {
      useViewer.setState({ weather: savedWeather, levelMode: savedLevelMode })
    }
    attached.dispose()
    expect(disposeCount).toBe(1)
    attached.dispose()
    expect(disposeCount).toBe(1)
  })
})

test('the sheet holds water for the eye, and only an eye in it sees the underside, through its one mirror texture', () => {
  setActiveDaylightAtmosphere({ skyRadiance: () => vec3(4, 0, 0) })
  const source = new MeshStandardNodeMaterial({ name: 'water', color: new Color('#22a6b8') })
  const mesh = new Mesh(new BoxGeometry(6, 1.4, 4), source)
  mesh.position.set(10, -0.7, 0)
  const attached = createWaterReflectorMaterial({ source, mesh, topLocalY: 0.7 })
  const surface = (x: number, y: number) => waterSurfaceOver({ x, y, z: 0 }, 0, () => false)
  expect(surface(10, -1)).toBeCloseTo(0)
  expect(surface(10, -1.5)).toBeNull()
  expect(surface(14, -1)).toBeNull()

  // The sheet was one-sided. Now both sides draw, but the shadow it casts and the sides an eye in
  // the air sees are what they were.
  expect(attached.material).toMatchObject({ side: DoubleSide, shadowSide: BackSide })
  const { emissiveNode, maskNode } = attached.material
  const shader = buildFragment(
    vec4((emissiveNode as Node<'vec3'>).mul(select(maskNode as Node<'bool'>, 1, 0)), 1),
  ).fragmentShader
  expect(shader.match(/: texture_/g)).toHaveLength(1)
  expect(shader.match(/: sampler/g)).toHaveLength(1)
  attached.dispose()
  expect(surface(10, -1)).toBeNull()

  const both = new MeshStandardNodeMaterial({ name: 'water', side: DoubleSide })
  const twoSided = createWaterReflectorMaterial({ source: both, mesh, topLocalY: 0.7 })
  expect(twoSided.material.maskNode).toBeNull()
  twoSided.dispose()
  setActiveDaylightAtmosphere(null)
})
