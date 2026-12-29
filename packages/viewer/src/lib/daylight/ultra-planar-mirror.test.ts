import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNodeId, sceneRegistry, useInteractive, useLiveTransforms } from '@pascal-app/core'
import {
  Box3,
  BoxGeometry,
  type Camera,
  type Color,
  Group,
  type Matrix4,
  Mesh,
  PerspectiveCamera,
  Scene,
  Texture,
  TextureLoader,
  Vector3,
  WebGPUCoordinateSystem,
} from 'three'
import { MeshStandardNodeMaterial, type Node, NodeFrame, WebGPURenderer } from 'three/webgpu'
import useViewer from '../../store/use-viewer'
import { carryNode, putDownNode } from '../carried-node'
import { createMaterial } from '../materials'
import { swingDoor } from './__tests__/swing-door'
import { roomProbeBindings } from './room-pmrem'
import { type MirrorSite, pickMirrors } from './ultra-mirror-picker'
import { createPlanarMirrorMaterial } from './ultra-planar-mirror'
import { createWaterReflectorMaterial } from './water-reflector'

const previous = useViewer.getState()
beforeEach(() => useViewer.setState({ renderQuality: 'ultra', renderContext: 'viewer' }))
afterEach(() => useViewer.setState(previous, true))

const camera = new PerspectiveCamera(65, 1.6, 0.05, 100)
camera.position.set(0.2, 1.5, 1)
camera.lookAt(0, 1, -2)
camera.updateMatrixWorld()

const { _updateCamera } = WebGPURenderer.prototype as unknown as {
  _updateCamera(this: object, camera: Camera, xr: boolean): Camera
}

/** Runs the reflectors as r187 does: each one again inside every reflection that shows it. */
function reflections(
  surfaces: { mesh: Mesh; material: MeshStandardNodeMaterial }[],
  { eye = camera, reversed = false } = {},
) {
  const scene = new Scene()
  const frame = new NodeFrame()
  const nodes = surfaces.map(({ mesh, material }) => {
    scene.add(mesh)
    mesh.material = material
    let node: Node | undefined
    const find = (child: Node) => {
      node ??= (child as Node & { reflector?: Node }).reflector
    }
    for (const value of Object.values(material)) if (value?.isNode) (value as Node).traverse(find)
    return { mesh, material, node: node! }
  })
  scene.updateMatrixWorld(true)
  let passes = 0
  const widths: number[] = []
  /** World to clip space of each pass, as it is drawn. */
  const projections: Matrix4[] = []
  let target: { width: number } | null = null
  const draw = (view: Camera) => {
    for (const { mesh, material, node } of nodes) {
      if (!mesh.visible) continue
      frame.camera = view
      frame.material = material
      frame.updateBeforeNode(node)
    }
  }
  frame.scene = scene
  frame.renderer = {
    toneMappingExposure: 1,
    coordinateSystem: WebGPUCoordinateSystem,
    reversedDepthBuffer: reversed,
    xr: { enabled: false },
    autoClear: true,
    getDrawingBufferSize: (size: { set(x: number, y: number): unknown }) => size.set(800, 500),
    getClearColor: (color: Color) => color,
    getClearAlpha: () => 1,
    setClearColor() {},
    getRenderTarget: () => target,
    setRenderTarget(next: { width: number } | null) {
      target = next
    },
    getMRT: () => null,
    setMRT() {},
    clear() {},
    render(_: Scene, view: Camera) {
      passes++
      widths.push(target!.width)
      _updateCamera.call(this, view, false)
      projections.push(view.projectionMatrix.clone().multiply(view.matrixWorldInverse))
      const { camera: outer, material } = frame
      draw(view)
      Object.assign(frame, { camera: outer, material })
    },
  } as unknown as WebGPURenderer
  const step = () => {
    frame.frameId++
    passes = 0
    _updateCamera.call(frame.renderer!, eye, false)
    draw(eye)
    return passes
  }
  return Object.assign(step, { widths, projections, renderer: frame.renderer })
}

const glass = (x: number, z: number) => {
  const mesh = new Mesh(new BoxGeometry(1.2, 1.8, 0.04), new MeshStandardNodeMaterial())
  mesh.position.set(x, 1.5, z)
  mesh.updateMatrixWorld(true)
  return mesh
}
const mirror = (mesh: Mesh<BoxGeometry, MeshStandardNodeMaterial>) => ({
  mesh,
  ...createPlanarMirrorMaterial({ source: mesh.material, mesh }),
})

test('mirrors that see each other settle after one pass each', () => {
  const frame = reflections([mirror(glass(-0.7, -2)), mirror(glass(0.7, -2.2))])
  expect(frame()).toBe(2)
  for (let i = 0; i < 8; i++) expect(frame()).toBe(0)
})

test('a mirror and a pool that see each other settle too', () => {
  const pool = new Mesh(new BoxGeometry(3, 0.02, 3), new MeshStandardNodeMaterial())
  pool.position.z = -1.5
  pool.updateMatrixWorld(true)
  const water = createWaterReflectorMaterial({ source: pool.material, mesh: pool, topLocalY: 0.01 })
  const frame = reflections([mirror(glass(0, -2)), { mesh: pool, material: water.material }])
  expect(frame()).toBe(2)
  for (let i = 0; i < 8; i++) expect(frame()).toBe(0)
})

test('mirrors and water clip at their own plane, with the nearest on top, in both depth conventions', () => {
  const pool = () => {
    const mesh = new Mesh(new BoxGeometry(30, 0.02, 30), new MeshStandardNodeMaterial())
    mesh.updateMatrixWorld(true)
    return {
      mesh,
      ...createWaterReflectorMaterial({ source: mesh.material, mesh, topLocalY: 0.01 }),
    }
  }
  const surfaces = [
    { make: () => mirror(glass(0, -2)), on: [0, 1, -1.98], along: [0.1, 0.2, 1] },
    { make: pool, on: [0, 0.01, -2], along: [0.05, 0.4, -1] },
  ] as const
  for (const { make, on, along } of surfaces) {
    // The last one is behind the mirror, the others ever farther in front of it.
    const points = [0.01, 0.3, 1, 2.5, 8, -0.05].map((far) =>
      new Vector3(...on).addScaledVector(new Vector3(...along), far),
    )
    const [standard, reversed] = [false, true].map((reversed) => {
      const eye = camera.clone()
      const surface = make()
      const frame = reflections([surface], { eye, reversed })
      // r187 resets the camera of a reflection on its first draw alone.
      for (let i = 0; i < 2; i++) {
        eye.position.x += 0.3
        eye.updateMatrixWorld()
        expect(frame()).toBe(1)
      }
      surface.dispose()
      return frame.projections.map((toClip) =>
        points.map((point) => point.clone().applyMatrix4(toClip)),
      )
    })
    expect(reversed).toHaveLength(2)
    for (const [pass, drawn] of reversed!.entries()) {
      for (const [i, point] of drawn.entries()) {
        const expected = standard![pass]![i]!
        expect(point.x).toBeCloseTo(expected.x, 5)
        expect(point.y).toBeCloseTo(expected.y, 5)
        expect(point.z).toBeCloseTo(1 - expected.z, 5)
      }
      const depths = drawn.map(({ z }) => z)
      expect(depths.pop()).toBeGreaterThan(1)
      expect(depths).toEqual([...depths].sort((a, b) => b - a))
      expect(depths[0]).toBeLessThan(1)
      expect(depths.at(-1)).toBeGreaterThan(0)
    }
  }
})

test('new geometry refreshes a mirror once', () => {
  const frame = reflections([mirror(glass(0, -2))])
  expect(frame()).toBe(1)
  expect(frame()).toBe(0)
  useViewer.setState({ geometryRevision: useViewer.getState().geometryRevision + 1 })
  expect(frame()).toBe(1)
  expect(frame()).toBe(0)
})

test('a room probe published after the capture refreshes a mirror once', () => {
  const frame = reflections([mirror(glass(0, -2))])
  frame()
  expect(frame()).toBe(0)
  const box = new Box3(new Vector3(), new Vector3(4, 3, 4))
  roomProbeBindings(frame.renderer).publish(0, 0, { box, origin: new Vector3(2, 1.5, 2) })
  expect(frame()).toBe(1)
  expect(frame()).toBe(0)
})

test('a map that lands after the capture refreshes a mirror', async () => {
  const load = TextureLoader.prototype.load
  let land = () => {}
  TextureLoader.prototype.load = (_url, onLoad) => {
    const texture = new Texture()
    land = () => onLoad?.(texture as Texture<HTMLImageElement>)
    return texture
  }
  try {
    createMaterial({ texture: { url: '/late-tile.png' } } as never)
    const frame = reflections([mirror(glass(0, -2))])
    expect(frame()).toBe(1)
    expect(frame()).toBe(0)
    land()
    expect(frame()).toBe(1)
    expect(frame()).toBe(0)
  } finally {
    TextureLoader.prototype.load = load
  }
})

test('a mirror is sharp at rest and draws a quarter of the pixels while the eye moves', () => {
  const frame = reflections([mirror(glass(0, -2))])
  const { x } = camera.position
  try {
    expect(frame()).toBe(1)
    for (let i = 1; i <= 6; i++) {
      camera.position.x = x + i * 0.3
      camera.updateMatrixWorld()
      frame()
    }
    // One more pass when it stops, then none.
    expect(frame()).toBe(1)
    for (let i = 0; i < 8; i++) expect(frame()).toBe(0)
  } finally {
    camera.position.x = x
    camera.updateMatrixWorld()
  }
  expect(frame.widths.at(0)).toBe(800)
  expect(new Set(frame.widths.slice(1, -1))).toEqual(new Set([400]))
  expect(frame.widths.at(-1)).toBe(800)
})

test('small mirrors take turns, at a quarter of the resolution', () => {
  const { x } = camera.position
  const mesh = (at: number) => glass(at, -2)
  const frame = reflections(
    [-0.8, 0, 0.8].map((at, updatePhase) => {
      const source = mesh(at)
      const options = { maxResolutionScale: 0.25, updateStride: 3, updatePhase }
      return {
        mesh: source,
        ...createPlanarMirrorMaterial({ source: source.material, mesh: source, ...options }),
      }
    }),
  )
  try {
    const passes = Array.from({ length: 12 }, (_, i) => {
      camera.position.x = x + i * 0.01
      camera.updateMatrixWorld()
      return frame()
    })
    expect(Math.max(...passes)).toBe(1)
    expect(passes.reduce((sum, n) => sum + n)).toBeGreaterThan(5)
    expect(new Set(frame.widths)).toEqual(new Set([200]))
  } finally {
    camera.position.x = x
    camera.updateMatrixWorld()
  }
})

test('a car that is held by its driver lets a mirror rest; a sofa that is dragged does not', () => {
  const car = new Group()
  sceneRegistry.nodes.set('item_car', car)
  const hold = (id: string) =>
    useLiveTransforms.getState().set(id, { position: [0, 0, 0], rotation: 0 })
  try {
    hold('item_car')
    carryNode('item_car', car)
    const frame = reflections([mirror(glass(0, -2))])
    expect(frame()).toBe(1)
    for (let i = 0; i < 4; i++) expect(frame()).toBe(0)
    hold('item_sofa')
    for (let i = 0; i < 4; i++) expect(frame()).toBe(1)
  } finally {
    putDownNode()
    sceneRegistry.nodes.clear()
    useLiveTransforms.setState({ transforms: new Map() })
  }
})

test('the nearest two mirrors in view get the passes, without taking turns', () => {
  const normal = new Vector3(0, 0, 1)
  const site = (x: number, z: number): MirrorSite => ({ mesh: glass(x, z), normal })
  const near = site(0, -2)
  const middle = site(0.5, -4)
  const far = site(-0.5, -6)
  const behind = site(0, 3)
  const sites = [far, behind, middle, near]
  const eye = new PerspectiveCamera(65, 1.6, 0.05, 100)
  const pick = (active: MirrorSite[]) => pickMirrors(sites, new Set(active), eye, 2)
  eye.position.set(0, 1.5, 0)
  expect(pick([])).toEqual([near, middle])

  // Turned away from every mirror, the two in use keep their slots.
  eye.rotation.y = Math.PI
  expect(pick([far, middle])).toEqual([middle, far])

  // Hidden storeys give up theirs.
  eye.rotation.y = 0
  const storey = new Group()
  storey.add(near.mesh)
  storey.visible = false
  expect(pick([near, middle])).toEqual([middle, far])

  // Two mirrors at almost the same distance do not swap as the eye sways between them.
  const left = site(-0.6, -3)
  const right = site(0.6, -3)
  for (const x of [-0.1, 0.1, -0.1]) {
    eye.position.x = x
    expect(pickMirrors([left, right], new Set([left]), eye, 1)).toEqual([left])
    expect(pickMirrors([left, right], new Set([right]), eye, 1)).toEqual([right])
  }
  eye.position.set(0.6, 1.5, -2.5)
  expect(pickMirrors([left, right], new Set([left]), eye, 1)).toEqual([right])
})

const pool = () => {
  const mesh = new Mesh(new BoxGeometry(3, 0.02, 3), new MeshStandardNodeMaterial())
  mesh.position.z = -1.5
  mesh.updateMatrixWorld(true)
  return { mesh, ...createWaterReflectorMaterial({ source: mesh.material, mesh, topLocalY: 0.01 }) }
}

test('a door that swings leaves a mirror a few small pictures, then one sharp one of where it landed', () => {
  const frame = reflections([mirror(glass(0, -2))])
  expect(frame()).toBe(1)
  for (let i = 0; i < 6; i++) expect(frame()).toBe(0)
  frame.widths.length = 0
  const passes = swingDoor(frame)
  expect(passes).toHaveLength(32)
  expect(passes.reduce((sum, n) => sum + n)).toBeLessThanOrEqual(7)
  expect(new Set(frame.widths)).toEqual(new Set([400]))
  frame.widths.length = 0
  expect(frame()).toBe(1)
  expect(frame.widths).toEqual([800])
  for (let i = 0; i < 8; i++) expect(frame()).toBe(0)
})

test('a pool holds its picture while a door swings, then takes one of where it landed', () => {
  const frame = reflections([pool()])
  expect(frame()).toBe(1)
  expect(swingDoor(frame)).toEqual(Array(32).fill(0))
  expect(frame()).toBe(1)
  for (let i = 0; i < 8; i++) expect(frame()).toBe(0)
})

test('a leaf that is rebuilt on each frame of its run costs the reflections no more', () => {
  const { geometryRevision } = useViewer.getState()
  const rebuild = () =>
    useViewer.setState({ geometryRevision: useViewer.getState().geometryRevision + 1 })
  try {
    const water = reflections([pool()])
    water()
    expect(swingDoor(water, rebuild)).toEqual(Array(32).fill(0))
    expect([water(), water()]).toEqual([1, 0])
    const glazed = reflections([mirror(glass(0, -2))])
    glazed()
    expect(swingDoor(glazed, rebuild).reduce((sum, n) => sum + n)).toBeLessThanOrEqual(7)
    expect([glazed(), glazed()]).toEqual([1, 0])
  } finally {
    useViewer.setState({ geometryRevision })
  }
})

test('an eye that walks past a swinging door still sees one last picture of where it landed', () => {
  const { x } = camera.position
  try {
    const frame = reflections([pool()])
    frame()
    const passes = swingDoor(frame, () => {
      camera.position.x += 0.02
      camera.updateMatrixWorld()
    })
    expect(passes.reduce((sum, n) => sum + n)).toBeLessThanOrEqual(9)
    expect(frame()).toBe(1)
    for (let i = 0; i < 8; i++) expect(frame()).toBe(0)
  } finally {
    camera.position.x = x
    camera.updateMatrixWorld()
  }
})

test('a door that is set down without a run refreshes both reflections at once', () => {
  const { doors } = useInteractive.getState()
  try {
    for (const surface of [mirror(glass(0, -2)), pool()]) {
      const frame = reflections([surface])
      frame()
      expect(frame()).toBe(0)
      useInteractive.getState().setDoorOpenState('door_set' as AnyNodeId, { swingAngle: 1 })
      expect([frame(), frame()]).toEqual([1, 0])
    }
  } finally {
    useInteractive.setState({ doors })
  }
})
