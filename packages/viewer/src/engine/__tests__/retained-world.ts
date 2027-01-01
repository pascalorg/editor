import {
  AmbientLight,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  DataTexture,
  DirectionalLight,
  DoubleSide,
  Group,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  type Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  PerspectiveCamera,
  Plane,
  PlaneGeometry,
  PointLight,
  RenderTarget,
  Scene,
  Vector3,
} from 'three'
import { renderGroup, uniform } from 'three/tsl'
import { ClippingGroup, MeshStandardNodeMaterial } from 'three/webgpu'
import { LayerPassIndex } from '../../lib/layer-pass'

/** Keeps the promise of `StaticRenderScene`: the mesh never moves and is not culled by Three. */
export function bake<T extends Object3D>(object: T): T {
  object.updateMatrixWorld(true)
  object.matrixAutoUpdate = object.matrixWorldAutoUpdate = false
  object.userData.staticBakedMesh = true
  return object
}

export function dataTexture(seed: number): DataTexture {
  const texture = new DataTexture(new Uint8Array(16).fill(seed), 2, 2)
  texture.needsUpdate = true
  return texture
}

/** One of everything that the beauty pass of a baked building holds. */
export function retainedWorld() {
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  camera.position.set(0, 1, 10)
  const sun = new DirectionalLight(0xffffff, 2)
  sun.position.set(1, 2, 3)
  const lamp = new PointLight(0xffaa00, 3)
  scene.add(new AmbientLight(0xffffff, 0.5), sun, lamp)

  const plain = [0xff0000, 0x00ff00, 0x0000ff].map((color) => new MeshStandardMaterial({ color }))
  const mapped = new MeshStandardMaterial({ map: dataTexture(7) })
  const cutout = new MeshStandardMaterial({ alphaTest: 0.5, alphaMap: dataTexture(9) })
  const tint = uniform(new Color(0x336699))
  const exposure = uniform(1).setGroup(renderGroup)
  const tinted = new MeshStandardNodeMaterial()
  tinted.colorNode = tint.mul(exposure)
  const perObject = new MeshStandardNodeMaterial()
  perObject.roughnessNode = uniform(0).onObjectUpdate(({ object }) => object!.userData.rough)
  /** Follows the material until it starts to read the object, or the camera. */
  const branch = { readsObject: false, readsView: false }
  const branching = new MeshStandardNodeMaterial()
  branching.metalnessNode = uniform(0).onObjectUpdate((frame) => {
    if (branch.readsView) return Math.abs(frame.camera!.position.x) / 4
    return branch.readsObject ? frame.object!.userData.rough : frame.material!.opacity / 2
  })
  // Read from the camera by this program alone.
  const facing = new MeshStandardNodeMaterial()
  facing.roughnessNode = uniform(0)
    .setGroup(renderGroup)
    .onRenderUpdate(({ camera: view }) => Math.abs(view!.position.x) / 4)
  const glass = new MeshStandardMaterial({ transparent: true, opacity: 0.4 })
  const pane = new MeshStandardMaterial({ transparent: true, opacity: 0.3, side: DoubleSide })

  const clip = new ClippingGroup()
  clip.clippingPlanes = [new Plane(new Vector3(0, -1, 0), 2)]
  const inert = new Group()
  scene.add(clip, inert)

  const place = <T extends Object3D>(object: T, x: number, y = 0, z = 0): T => {
    object.position.set(x, y, z)
    return object
  }
  const page = new BoxGeometry(1, 2, 1)
  const baked: Mesh[] = []
  const all = [...plain, mapped, cutout, tinted]
  for (let i = 0; i < 12; i++) {
    const geometry = i % 4 === 0 ? page : new BoxGeometry(1, 1 + i / 10, 1)
    const mesh = place(new Mesh(geometry, all[i % all.length]), (i % 4) - 2, 0, -i)
    mesh.receiveShadow = i % 2 === 0
    baked.push(bake(mesh))
  }
  scene.add(...baked)
  // A page of merged parts, of which each pass submits some ranges.
  const ranged = bake(place(new Mesh<BoxGeometry, Material | Material[]>(page.clone()), 1, 2, -2))
  ranged.material = [plain[1]!]
  ranged.geometry.clearGroups()
  ranged.geometry.addGroup(0, 6, 0)
  ranged.geometry.addGroup(12, 18, 0)
  const instanced = new InstancedMesh(new BoxGeometry(), plain[2], 3)
  for (let i = 0; i < 3; i++) {
    instanced.setMatrixAt(i, new Matrix4().makeTranslation(i, -2, -4))
    instanced.setColorAt(i, new Color(i / 3, 1, 1))
  }
  bake(instanced)
  const [objectDriven, branched, turned] = [perObject, branching, facing].map((material, i) => {
    const mesh = bake(place(new Mesh(new BoxGeometry(), material), 2 - i, 1, -3))
    mesh.userData.rough = 0.5
    return mesh
  })
  scene.add(ranged, instanced, objectDriven!, branched!, turned!)

  const clipped = [plain[0]!, mapped].map((material, i) =>
    bake(place(new Mesh(new BoxGeometry(), material), i, 1, -1)),
  )
  const mover = place(new Mesh(new BoxGeometry(), plain[0]), -1, 1, 1)
  const inClip = place(new Mesh(new BoxGeometry(), plain[1]), -2, 1, 1)
  clip.add(...clipped, inClip)
  inert.add(mover)
  const wire = new BufferGeometry()
  wire.setAttribute('position', new BufferAttribute(new Float32Array([0, 0, 0, 1, 1, 0]), 3))
  inert.add(new LineSegments(wire, new LineBasicMaterial({ color: 0xffffff })))
  const panes = [glass, glass, pane].map((material, i) =>
    bake(place(new Mesh(new PlaneGeometry(2, 2), material), i - 1, 0, i + 2)),
  )
  scene.add(...panes)

  const target = new RenderTarget(16, 16)
  const opaque = [...plain, mapped, cutout]
  /** What the callbacks of the meshes have to say, in order. */
  const calls: string[] = []
  return {
    /** Which of the lightings of the renderer the pass uses, see `Arm`. */
    lighting: 0,
    scene,
    camera,
    target,
    sun,
    lamp,
    clip,
    baked,
    ranged,
    instanced,
    objectDriven: objectDriven!,
    branched: branched!,
    branch,
    mover,
    panes,
    opaque,
    mapped,
    glass,
    tint,
    exposure,
    calls,
    /** Watches the layers of the scene, as the viewer does for its passes of one layer. */
    index: null as LayerPassIndex | null,
  }
}

export function watchLayers(world: RetainedWorld): void {
  world.index = new LayerPassIndex(world.scene, [3])
}

export type RetainedWorld = ReturnType<typeof retainedWorld>

/** Every opaque draw of the world. */
export const REPLAYED = 23
/** What the settled world leaves to Three, by reason: nothing. */
export const HELD: Record<string, number> = {}
export const STILL = { replayed: REPLAYED, reasons: HELD }
