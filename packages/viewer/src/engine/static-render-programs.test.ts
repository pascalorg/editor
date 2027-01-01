import { afterEach, expect, test } from 'bun:test'
import {
  BufferAttribute,
  DynamicDrawUsage,
  type Material,
  type Mesh,
  MeshStandardMaterial,
  type Object3D,
  RenderTarget,
} from 'three'
import {
  materialReference,
  mrt,
  output,
  referenceAttribute,
  renderGroup,
  uniform,
  velocity,
} from 'three/tsl'
import { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { type Arms, createSettledArms, drawBoth } from './__tests__/retained-arms'
import {
  dataTexture,
  HELD,
  REPLAYED,
  type RetainedWorld,
  retainedWorld,
} from './__tests__/retained-world'
import { runUpdates, Snapshot, TracedFrame } from './static-render-programs'

let arms: Arms<RetainedWorld>
const draw = (change?: (world: RetainedWorld) => unknown) => drawBoth(arms, change)
const some = (reason: string, count: number) => ({ [reason]: count, ...HELD })

afterEach(() => arms?.retained.controller.dispose())

/** Two materials with one program, that differ in every input. The second one stays as it is. */
function surfacedWorld() {
  const world = retainedWorld()
  const other = new MeshStandardMaterial()
  const surfaces = [0, 1].map((i) => {
    const material = new MeshPhysicalNodeMaterial({
      color: 0x808080 + i,
      emissive: 0x101010,
      roughness: 0.3 + i / 5,
      alphaTest: 0.1,
      clearcoat: 0.5,
      map: dataTexture(10 + i),
      normalMap: dataTexture(20 + i),
      aoMap: dataTexture(30 + i),
      emissiveMap: dataTexture(40 + i),
    })
    material.roughnessNode = materialReference('roughness', 'float', other)
    return material
  })
  surfaces.forEach(({ map, normalMap }, i) => {
    map!.offset.setX(0.3 + i / 5)
    normalMap!.offset.setX(0.4 + i / 5)
  })
  world.baked.forEach((mesh, i) => {
    mesh.material = surfaces[i % 2]!
  })
  return { ...world, other, surface: surfaces[0]! }
}

type Surfaced = ReturnType<typeof surfacedWorld>
const surfaceInputs: [string, (world: Surfaced) => unknown][] = [
  ['color', ({ surface }) => surface.color.set(0x123456)],
  ['emissive color', ({ surface }) => surface.emissive.set(0x654321)],
  ['emissive intensity', ({ surface }) => Object.assign(surface, { emissiveIntensity: 2 })],
  ['metalness', ({ surface }) => Object.assign(surface, { metalness: 0.7 })],
  ['opacity', ({ surface }) => Object.assign(surface, { opacity: 0.7 })],
  ['alpha test', ({ surface }) => Object.assign(surface, { alphaTest: 0.2 })],
  ['clearcoat', ({ surface }) => Object.assign(surface, { clearcoat: 0.8 })],
  ['normal scale', ({ surface }) => surface.normalScale.set(0.5, 0.5)],
  ['ambient occlusion', ({ surface }) => Object.assign(surface, { aoMapIntensity: 0.4 })],
  ['transform of a texture', ({ surface }) => surface.map!.offset.set(0.1, 0.2)],
  ['transform of the normals', ({ surface }) => surface.normalMap!.repeat.set(3, 2)],
  ['swapped texture', ({ surface }) => Object.assign(surface, { map: dataTexture(50) })],
  // Three reads neither before it compiles the material again.
  ['texture for later', ({ surface }) => Object.assign(surface, { metalnessMap: dataTexture(60) })],
  ['texture taken back', ({ surface }) => Object.assign(surface, { metalnessMap: null })],
]

test('every input of a material reaches its own draws, in one frame', async () => {
  const surfaced = await createSettledArms(surfacedWorld)
  arms = surfaced
  const { length } = surfaced.retained.world.baked
  for (const [name, change] of surfaceInputs) {
    expect(drawBoth(surfaced, change).reasons, name).toEqual(some('material', length / 2))
    expect(draw().replayed, name).toBe(REPLAYED)
  }
  const { reasons } = drawBoth(surfaced, ({ other }) => Object.assign(other, { roughness: 0.1 }))
  expect(reasons).toEqual(some('material', length))
})

test('the velocity target compares with the last view of the camera', async () => {
  const build = () => {
    const world = retainedWorld()
    world.target = new RenderTarget(16, 16, { count: 2 })
    for (const [i, name] of ['output', 'velocity'].entries()) world.target.textures[i]!.name = name
    return world
  }
  arms = await createSettledArms(build, (renderer) => renderer.setMRT(mrt({ output, velocity })))
  // A draw that this target has not seen settles for one more frame.
  draw()
  for (const x of [0.5, 1, 1])
    expect(draw(({ camera }) => camera.position.setX(x)).replayed).toBe(REPLAYED)
})

test('a shared uniform that follows the material has the value of the first draw', async () => {
  arms = await createSettledArms(() => {
    const world = retainedWorld()
    const dim = uniform(0)
      .setGroup(renderGroup)
      .onObjectUpdate(({ material }) => material!.userData.dim)
    const materials = [0.2, 0.8].map((value) => {
      const material = new MeshStandardNodeMaterial()
      material.metalnessNode = dim
      material.userData.dim = value
      return material
    })
    for (const [i, mesh] of world.baked.entries()) mesh.material = materials[i % 2]!
    return world
  })
  expect(draw().replayed).toBe(REPLAYED)
  // The draws come front to back.
  const hideFirst = ({ baked }: RetainedWorld) => Object.assign(baked[0]!, { visible: false })
  expect(draw(hideFirst).replayed).toBe(REPLAYED - 1)
})

const setHeat = (object: Object3D, value: number) =>
  Object.assign(object, { heat: new BufferAttribute(new Float32Array(72).fill(value), 3) })

test('a buffer that a node takes from the object can be another one', async () => {
  arms = await createSettledArms(() => {
    const world = retainedWorld()
    const material = new MeshStandardNodeMaterial()
    material.colorNode = referenceAttribute('heat', 'vec3')
    setHeat(world.mover, 0.5)
    ;(world.mover as Mesh<any, Material>).material = material
    return world
  })
  expect(draw().replayed).toBe(REPLAYED)
  expect(draw(({ mover }) => setHeat(mover, 1)).reasons).toEqual(some('geometry', 1))
})

test('instances that turn dynamic are uploaded on every frame', async () => {
  arms = await createSettledArms(() => {
    const world = retainedWorld()
    delete world.instanced.userData.staticBakedMesh
    return world
  })
  expect(draw().replayed).toBe(REPLAYED)
  for (const x of [1, 2]) {
    const move = ({ instanced: { instanceMatrix } }: RetainedWorld) => {
      instanceMatrix.setUsage(DynamicDrawUsage)
      instanceMatrix.array[12] = x
    }
    expect(draw(move).reasons).toEqual(some('dynamic instances', 1))
  }
})

test.each([[[1, 2]], [['a', 'b']]])('a shorter list of inputs is another one: %p', (list) => {
  const read = (values: unknown[]) =>
    runUpdates({ run: [], read: values.map((value) => ({ value })) as never }, new TracedFrame())
  const snapshot = new Snapshot()
  read(list)
  expect(snapshot.take()).toBe(true)
  read(list)
  expect(snapshot.matches()).toBe(true)
  read(list.slice(0, 1))
  expect(snapshot.matches()).toBe(false)
})
