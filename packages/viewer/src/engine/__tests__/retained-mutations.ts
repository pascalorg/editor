import {
  BackSide,
  BoxGeometry,
  BufferGeometry,
  Color,
  DepthTexture,
  DoubleSide,
  FloatType,
  Fog,
  FrontSide,
  InstancedBufferAttribute,
  Layers,
  type Material,
  Mesh,
  MeshStandardMaterial,
  NoBlending,
  NormalBlending,
  Plane,
  PointLight,
  UnsignedShortType,
  Vector3,
} from 'three'
import { isLayoutObserved } from '../../lib/layer-pass'
import { bumpRenderImmutabilityEpoch } from '../static-render-immutability'
import { bake, dataTexture, type RetainedWorld, watchLayers } from './retained-world'

export type Roll = () => number

export function random(seed: number): Roll {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

export const pick = <T>(list: readonly T[], roll: Roll): T =>
  list[Math.floor(roll() * list.length)]!

type Callback = 'onBeforeRender' | 'onAfterRender'

/** The calls end up in the scene, so that two worlds can be compared. */
function toggleCallback(world: RetainedWorld, mesh: Mesh, name: Callback): void {
  if (Object.hasOwn(mesh, name)) delete (mesh as Partial<Mesh>)[name]
  else
    mesh[name] = () => {
      world.calls.push(`${name} ${world.baked.indexOf(mesh)}`)
    }
}

/** Everything the viewer, its host or a node can do to the scene between two frames. */
export const mutations: Record<string, (world: RetainedWorld, roll: Roll) => unknown> = {
  camera({ camera }, roll) {
    camera.position.x = roll() * 4 - 2
    camera.rotation.y = roll() - 0.5
  },
  'camera layers': ({ camera }) => camera.layers.toggle(3),
  'camera replaced': (world, roll) => {
    world.camera = world.camera.clone()
    world.camera.position.x = roll() * 4 - 2
  },
  'one hidden': ({ baked }, roll) => {
    const mesh = pick(baked, roll)
    mesh.visible = !mesh.visible
  },
  'many hidden': ({ baked }, roll) => {
    for (const mesh of baked) mesh.visible = roll() > 0.3
  },
  layers: ({ baked }, roll) => {
    const { layers } = pick(baked, roll)
    layers.set(layers.mask === 1 ? 3 : 0)
  },
  'layers replaced': ({ baked }, roll) => {
    const layers = new Layers()
    layers.set(roll() > 0.5 ? 3 : 0)
    pick(baked, roll).layers = layers
  },
  'group layers': ({ clip }) => clip.layers.toggle(0),
  'layers unwatched': (world, roll) => {
    world.index?.dispose()
    if (world.index && roll() > 0.5) watchLayers(world)
  },
  'frustum culling': ({ baked }, roll) => {
    const mesh = pick(baked, roll)
    mesh.frustumCulled = !mesh.frustumCulled
  },
  'own culling test': ({ baked, mover }, roll) => {
    const seen = roll() > 0.5
    pick([...baked, mover, mover], roll).intersectsFrustum = () => seen
  },
  'other ranges': ({ ranged: { geometry } }, roll) => {
    geometry.clearGroups()
    const count = Math.floor(roll() * 4)
    for (let i = 0; i < count; i++) geometry.addGroup(i * 6, 6, 0)
  },
  'range length': ({ ranged }, roll) => {
    for (const group of ranged.geometry.groups) group.count = roll() > 0.5 ? 6 : 3
  },
  'range material': ({ ranged, opaque }, roll) => {
    ;(ranged.material as Material[])[0] = pick(opaque, roll)
  },
  'draw range replaced': ({ baked }, roll) => {
    pick(baked, roll).geometry.drawRange = { start: 6, count: 6 * Math.floor(roll() * 5) }
  },
  'draw range': ({ baked }, roll) => {
    pick(baked, roll).geometry.setDrawRange(0, 6 + 6 * Math.floor(roll() * 5))
  },
  color: ({ opaque }, roll) => void pick(opaque, roll).color.setRGB(roll(), roll(), roll()),
  roughness: ({ opaque }, roll) => Object.assign(pick(opaque, roll), { roughness: roll() }),
  'flat shading': ({ opaque }, roll) => {
    const material = pick(opaque, roll)
    material.flatShading = !material.flatShading
    material.needsUpdate = true
  },
  side: ({ opaque }, roll) =>
    Object.assign(pick(opaque, roll), { side: pick([FrontSide, BackSide, DoubleSide], roll) }),
  blending: ({ opaque }, roll) =>
    Object.assign(pick(opaque, roll), { blending: pick([NoBlending, NormalBlending], roll) }),
  'depth write': ({ opaque }, roll) => {
    const material = pick(opaque, roll)
    material.depthWrite = !material.depthWrite
  },
  'polygon offset': ({ opaque }, roll) => {
    const material = pick(opaque, roll)
    material.polygonOffset = !material.polygonOffset
    material.polygonOffsetFactor = roll()
  },
  wireframe: ({ opaque }, roll) => {
    const material = pick(opaque, roll)
    material.wireframe = !material.wireframe
  },
  transparent: ({ opaque }, roll) => {
    const material = pick(opaque, roll)
    material.transparent = !material.transparent
  },
  'material visible': ({ opaque }, roll) => {
    const material = pick(opaque, roll)
    material.visible = !material.visible
  },
  'material disposed': ({ opaque }, roll) => pick(opaque, roll).dispose(),
  'material swapped': ({ baked, opaque }, roll) =>
    Object.assign(pick(baked, roll), { material: pick(opaque, roll) }),
  'new material': ({ baked }, roll) => {
    pick(baked, roll).material = new MeshStandardMaterial({ color: roll() * 0xffffff })
  },
  'texture written': ({ mapped }, roll) => {
    const { map } = mapped
    ;(map!.image.data as Uint8Array).fill(roll() * 255)
    map!.needsUpdate = true
  },
  'texture swapped': ({ mapped }, roll) =>
    Object.assign(mapped, { map: dataTexture(roll() * 255) }),
  'texture disposed': ({ mapped }) => mapped.map!.dispose(),
  'own uniform': ({ tint }, roll) => void tint.value.setRGB(roll(), roll(), roll()),
  'shared uniform': ({ exposure }, roll) => Object.assign(exposure, { value: roll() }),
  'object uniform': ({ objectDriven }, roll) =>
    Object.assign(objectDriven.userData, { rough: roll() }),
  'object uniform found': ({ branch, branched }, roll) => {
    branch.readsObject = true
    branched.userData.rough = roll()
  },
  'object uniform reads the view': ({ branch }, roll) => {
    if (roll() < 0.3) branch.readsObject = branch.readsView = true
  },
  'object moved': ({ mover }, roll) => void mover.position.set(roll() * 2 - 1, roll(), 1),
  'object mirrored': ({ mover }) => Object.assign(mover.scale, { x: -mover.scale.x }),
  'object far away': ({ mover }, roll) => void mover.position.set(roll() * 60 - 30, 0, 1),
  'object scaled': ({ mover }, roll) => mover.scale.setScalar(roll() * 20),
  'matrix replaced': ({ mover }, roll) => {
    mover.matrixWorld = mover.matrixWorld.clone()
    mover.position.x = roll() * 20 - 10
  },
  'sphere moved': ({ baked }, roll) => {
    const { geometry } = pick(baked, roll)
    geometry.boundingSphere?.center.setX(roll() * 20 - 10)
  },
  'sphere shrunk': ({ baked }, roll) => {
    const { geometry } = pick(baked, roll)
    if (geometry.boundingSphere) geometry.boundingSphere.radius = roll() - 0.2
  },
  'sphere lost': ({ baked }, roll) => {
    pick(baked, roll).geometry.boundingSphere = null
  },
  'sphere of the instances': ({ instanced }, roll) => {
    if (roll() > 0.5) instanced.boundingSphere = null
    else instanced.boundingSphere?.center.setX(roll() * 20 - 10)
  },
  'vertices written': ({ mover }, roll) => {
    const { position } = mover.geometry.attributes
    position!.setX(0, roll())
    position!.needsUpdate = true
  },
  'geometry swapped': ({ baked }, roll) => {
    pick(baked, roll).geometry = new BoxGeometry(1 + roll(), 1, 1)
  },
  'geometry with the same buffers': ({ baked }, roll) => {
    const mesh = pick(baked, roll)
    const { index, attributes } = mesh.geometry
    mesh.geometry = new BufferGeometry()
    mesh.geometry.index = index
    Object.assign(mesh.geometry.attributes, attributes)
    mesh.geometry.setDrawRange(0, 6 + 6 * Math.floor(roll() * 5))
  },
  'index swapped': ({ baked }, roll) => {
    const { geometry } = pick(baked, roll)
    const index = geometry.index!.clone()
    index.array.fill(0, 0, 3 + 3 * Math.floor(roll() * 5))
    geometry.setIndex(index)
  },
  'attribute swapped': ({ baked }, roll) => {
    const { position } = new BoxGeometry(1 + roll(), 1, 1).attributes
    pick(baked, roll).geometry.setAttribute('position', position!)
  },
  'geometry disposed': ({ baked }, roll) => pick(baked, roll).geometry.dispose(),
  'triangles blanked': ({ baked }, roll) => {
    const index = pick(baked, roll).geometry.index!
    index.array.fill(0, 0, 6)
    index.needsUpdate = true
  },
  'instance moved': ({ instanced: { instanceMatrix } }, roll) => {
    instanceMatrix.array[12] = roll()
    instanceMatrix.needsUpdate = true
  },
  'instances replaced': ({ instanced }, roll) => {
    instanced.instanceMatrix = instanced.instanceMatrix.clone()
    instanced.instanceMatrix.array[13] = roll()
  },
  'instance colors': ({ instanced }, roll) => {
    const colors = Float32Array.from({ length: 9 }, roll)
    instanced.instanceColor = new InstancedBufferAttribute(colors, 3)
  },
  'instance count': ({ instanced }, roll) =>
    Object.assign(instanced, { count: Math.floor(roll() * 4) }),
  resize: ({ target }, roll) => {
    const size = 16 + Math.floor(roll() * 4)
    target.setSize(size, size)
  },
  'depth format': ({ target }, roll) => {
    const type = roll() > 0.5 ? FloatType : UnsignedShortType
    target.depthTexture = new DepthTexture(target.width, target.height, type)
    target.dispose()
  },
  'other lights': (world) => {
    world.lighting = 1 - world.lighting
  },
  'light intensity': ({ lamp }, roll) => Object.assign(lamp, { intensity: roll() * 3 }),
  'light toggled': ({ lamp }) => Object.assign(lamp, { visible: !lamp.visible }),
  'sun moved': ({ sun }, roll) => void sun.position.set(roll() * 4 - 2, 2, 3),
  'shadow settings': ({ sun }, roll) =>
    Object.assign(sun.shadow, { bias: roll() / 50, normalBias: roll() / 50, radius: roll() * 4 }),
  'light added': ({ scene }, roll) => {
    if (roll() < 0.3) scene.add(new PointLight(0xffffff, 1))
  },
  fog: ({ scene }, roll) =>
    Object.assign(scene, { fog: scene.fog ? null : new Fog(0xffffff, 1, roll() * 50) }),
  background: ({ scene }, roll) => {
    scene.background = roll() > 0.5 ? new Color(roll(), roll(), roll()) : null
  },
  'clip moved': ({ clip }, roll) => {
    for (const plane of clip.clippingPlanes) plane.constant = roll() * 4
  },
  'clip count': ({ clip }, roll) => {
    const plane = () => new Plane(new Vector3(0, -1, 0), roll() * 3)
    clip.clippingPlanes = Array.from({ length: Math.floor(roll() * 3) }, plane)
  },
  'clip toggled': ({ clip }) => Object.assign(clip, { enabled: !clip.enabled }),
  'clip intersection': ({ clip }) =>
    Object.assign(clip, { clipIntersection: !clip.clipIntersection }),
  'clip hidden': ({ clip }) => Object.assign(clip, { visible: !clip.visible }),
  'clip order': ({ clip }, roll) => Object.assign(clip, { renderOrder: Math.floor(roll() * 3) }),
  // The pass does so with its proxy for the section cut, which no index watches.
  'clip children replaced': ({ scene, clip }, roll) => {
    if (!isLayoutObserved(scene)) clip.children = clip.children.slice(0, Math.floor(roll() * 5))
  },
  'receives shadows': ({ baked }, roll) => {
    const mesh = pick(baked, roll)
    mesh.receiveShadow = !mesh.receiveShadow
  },
  'render order': ({ baked }, roll) =>
    Object.assign(pick(baked, roll), { renderOrder: Math.floor(roll() * 3) }),
  'children reordered': ({ scene: { children } }, roll) => {
    children.push(...children.splice(Math.floor(roll() * children.length), 1))
  },
  'children replaced': ({ scene }) => Object.assign(scene, { children: [...scene.children] }),
  'added or removed': ({ scene, baked }, roll) => {
    const mesh = pick(baked, roll)
    if (mesh.parent) mesh.removeFromParent()
    else scene.add(mesh)
  },
  'clipped or not': ({ scene, clip, baked }, roll) => {
    const mesh = pick(baked, roll)
    ;(mesh.parent === clip ? scene : clip).add(mesh)
  },
  'new mesh': ({ scene, baked, opaque }, roll) => {
    const mesh = new Mesh(new BoxGeometry(), pick(opaque, roll))
    mesh.position.set(roll() * 2 - 1, roll(), -roll() * 5)
    baked.push(bake(mesh))
    scene.add(mesh)
  },
  'child mesh': ({ baked, opaque }, roll) => {
    const mesh = pick(baked, roll)
    if (mesh.children.length) mesh.clear()
    else mesh.add(new Mesh(new BoxGeometry(), pick(opaque, roll)))
  },
  'recompiled during the pass': ({ baked, mapped }, roll) => {
    const mesh = pick(baked, roll)
    if (Object.hasOwn(mesh, 'onBeforeRender')) delete (mesh as Partial<Mesh>).onBeforeRender
    else
      mesh.onBeforeRender = () => {
        mapped.flatShading = !mapped.flatShading
        mapped.needsUpdate = true
      }
  },
  'called before': (world, roll) =>
    toggleCallback(world, pick(world.baked, roll), 'onBeforeRender'),
  'called after': (world, roll) => toggleCallback(world, pick(world.baked, roll), 'onAfterRender'),
  glass: ({ glass }, roll) => Object.assign(glass, { opacity: roll() }),
  epoch: () => void bumpRenderImmutabilityEpoch('engine'),
}
