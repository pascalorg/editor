import { describe, expect, spyOn, test } from 'bun:test'
import {
  BackSide,
  Bone,
  BoxGeometry,
  BufferGeometry,
  DoubleSide,
  FrontSide,
  Group,
  InstancedMesh,
  Line,
  LineBasicMaterial,
  type Material,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  Points,
  PointsMaterial,
  Skeleton,
  SkinnedMesh,
  Texture,
  Vector3,
} from 'three'
import { createRobotAppearance } from './appearance'
import { createRobotDisposer } from './dispose'

/**
 * How a built robot is shown and freed: a colour made from the URDF follows the viewer's shading,
 * a loaded file's own material keeps its maps; tearing down frees each geometry, material and
 * texture the robot owns once, on meshes, lines and points, and never a viewer material it shares.
 */

const TEXTURES_ON = { shading: 'rendered', textures: true, colorPreset: 'clay' } as const
const TEXTURES_OFF = { ...TEXTURES_ON, textures: false } as const

/** Counts each resource's dispose calls. */
function counted<T extends { dispose(): void }>(resource: T, counts: Map<object, number>): T {
  const dispose = resource.dispose.bind(resource)
  resource.dispose = () => {
    counts.set(resource, (counts.get(resource) ?? 0) + 1)
    dispose()
  }
  return resource
}

function robot(counts: Map<object, number>) {
  const urdf = counted(new MeshStandardMaterial({ color: '#f58c29' }), counts)
  urdf.userData.robotUrdfMaterial = true
  const normalMap = counted(new Texture(), counts)
  const loaded = counted(new MeshStandardMaterial({ normalMap, metalness: 0.8 }), counts)
  const shared = counted(new BoxGeometry(), counts)
  const root = new Group()
  root.add(
    new Mesh(shared, urdf),
    new Mesh(shared, loaded),
    new Line(counted(new BufferGeometry(), counts), counted(new LineBasicMaterial(), counts)),
    new Points(counted(new BufferGeometry(), counts), counted(new PointsMaterial(), counts)),
  )
  return { root, urdf, loaded, normalMap, shared }
}

describe('a built robot', () => {
  test('keeps a loaded material as authored and turns a URDF colour into the viewer material', () => {
    const counts = new Map<object, number>()
    const { root, urdf, loaded } = robot(counts)
    const appearance = createRobotAppearance({ ghost: false })
    appearance.adopt(root)
    appearance.apply(TEXTURES_ON)
    const [fromUrdf, fromFile] = root.children as Mesh[]
    expect(fromFile!.material).toBe(loaded)
    expect((fromFile!.material as MeshStandardMaterial).normalMap).not.toBeNull()
    expect(fromUrdf!.material).not.toBe(urdf)
    appearance.apply(TEXTURES_OFF)
    expect(fromUrdf!.material).toBe(fromFile!.material as Material)
  })

  test('frees what it owns once each, including lines, points and textures; never a shared material', () => {
    const counts = new Map<object, number>()
    const { root, urdf, loaded, normalMap, shared } = robot(counts)
    const appearance = createRobotAppearance({ ghost: false })
    appearance.adopt(root)
    appearance.apply(TEXTURES_OFF)
    const viewerShared = spyOn((root.children[0] as Mesh).material as Material, 'dispose')
    appearance.dispose()
    for (const resource of [urdf, loaded, normalMap, shared]) expect(counts.get(resource)).toBe(1)
    for (const object of root.children.slice(2) as Array<Line | Points>) {
      expect(counts.get(object.geometry)).toBe(1)
      expect(counts.get(object.material as Material)).toBe(1)
    }
    expect(viewerShared).not.toHaveBeenCalled()
    viewerShared.mockRestore()
  })
})

describe('a loaded file drawn from both sides', () => {
  const triangles = (mesh: Mesh) => {
    const geometry = mesh.geometry
    return (geometry.index ? geometry.index.count : geometry.getAttribute('position').count) / 3
  }
  /** The outward normal of a mesh's triangle, from its winding. */
  const facing = (mesh: Mesh, triangle: number) => {
    const position = mesh.geometry.getAttribute('position')
    const [a, b, c] = [0, 1, 2].map((k) =>
      new Vector3().fromBufferAttribute(position, triangle * 3 + k),
    )
    return new Vector3().subVectors(b!, a!).cross(new Vector3().subVectors(c!, a!)).normalize()
  }

  test('keeps its back faces as geometry, drawn front-sided, for every mesh sharing the material', () => {
    const doubled = new MeshStandardMaterial({ side: DoubleSide })
    const backOnly = new MeshStandardMaterial({ side: BackSide })
    const sheet = new Mesh(new PlaneGeometry(), doubled)
    const curtain = new Mesh(new PlaneGeometry(), doubled)
    const inside = new Mesh(new PlaneGeometry(), backOnly)
    const file = new Group().add(sheet, curtain, inside)
    const appearance = createRobotAppearance({ ghost: false })
    appearance.adopt(file)
    appearance.apply(TEXTURES_ON)
    expect([sheet, curtain].map(triangles)).toEqual([4, 4])
    expect(triangles(inside)).toBe(2)
    expect([doubled.side, backOnly.side]).toEqual([FrontSide, FrontSide])
    // The plane faces +Z; its baked copy faces −Z, normals with it.
    expect(facing(sheet, 0).z).toBeCloseTo(1, 9)
    expect(facing(sheet, 2).z).toBeCloseTo(-1, 9)
    expect(facing(inside, 0).z).toBeCloseTo(-1, 9)
    expect(inside.geometry.getAttribute('normal').getZ(0)).toBeCloseTo(-1, 9)
    appearance.dispose()
  })

  test('a multi-material mesh keeps each group to its own sides', () => {
    const geometry = new PlaneGeometry(1, 1, 2, 1)
    geometry.clearGroups()
    geometry.addGroup(0, 6, 0)
    geometry.addGroup(6, 6, 1)
    const front = new MeshStandardMaterial()
    const both = new MeshStandardMaterial({ side: DoubleSide })
    const mesh = new Mesh(geometry, [front, both])
    createRobotAppearance({ ghost: false }).adopt(new Group().add(mesh))
    expect(mesh.geometry.groups).toEqual([
      { start: 0, count: 6, materialIndex: 0 },
      { start: 6, count: 6, materialIndex: 1 },
      { start: 18, count: 6, materialIndex: 1 },
    ])
  })
})

describe('freeing a robot', () => {
  test('closes an image textures share once, and frees instance buffers and a skeleton once', () => {
    const image = { close() {} }
    const closes = spyOn(image, 'close')
    const imageBitmap = globalThis.ImageBitmap
    // The test runtime has no ImageBitmap: a stand-in class makes this image one.
    globalThis.ImageBitmap = class {} as typeof ImageBitmap
    Object.setPrototypeOf(image, globalThis.ImageBitmap.prototype)
    try {
      const counts = new Map<object, number>()
      const map = counted(new Texture(image), counts)
      const clone = counted(map.clone(), counts)
      const first = new MeshStandardMaterial({ map })
      const second = new MeshStandardMaterial({ map: clone })
      const instanced = counted(new InstancedMesh(new BoxGeometry(), first, 4), counts)
      const bone = new Bone()
      const skeleton = counted(new Skeleton([bone]), counts)
      const skinned = new SkinnedMesh(new BoxGeometry(), second)
      skinned.add(bone)
      skinned.bind(skeleton)
      const twin = new SkinnedMesh(new BoxGeometry(), second)
      twin.bind(skeleton)
      const root = new Group().add(instanced, skinned, twin)
      const disposer = createRobotDisposer()
      disposer.object(root)
      disposer.object(root)
      expect(closes).toHaveBeenCalledTimes(1)
      for (const resource of [map, clone, instanced, skeleton]) expect(counts.get(resource)).toBe(1)
    } finally {
      globalThis.ImageBitmap = imageBitmap
    }
  })
})
