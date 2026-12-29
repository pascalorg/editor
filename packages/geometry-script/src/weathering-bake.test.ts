import { describe, expect, test } from 'bun:test'
import * as THREE from 'three'
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { compileGeometryScript } from './compile'
import {
  applyHardSurfaceWeathering,
  HARD_SURFACE_WEATHERING_PRESETS,
  type HardSurfaceWeathering,
} from './weathering-bake'

const steel = (options: THREE.MeshStandardMaterialParameters = {}) =>
  new THREE.MeshStandardMaterial({ color: 0x404040, metalness: 0.6, roughness: 0.5, ...options })

const only = (channel: keyof HardSurfaceWeathering): HardSurfaceWeathering => ({
  edge: 0,
  cavity: 0,
  ground: 0,
  dust: 0,
  [channel]: 1,
})

const maskOf = (mesh: THREE.Mesh) =>
  mesh.geometry.getAttribute('_weathering') as THREE.BufferAttribute

/** Triangles of a mesh in the space of the build, with the mask at each corner. */
function faces(mesh: THREE.Mesh) {
  mesh.updateWorldMatrix(true, false)
  const { index } = mesh.geometry
  const [position, normal] = ['position', 'normal'].map((name) =>
    mesh.geometry.getAttribute(name),
  ) as THREE.BufferAttribute[]
  const mask = maskOf(mesh)
  const corners = Array.from({ length: index?.count ?? position!.count }, (_, i) => {
    const v = index ? index.getX(i) : i
    return {
      point: new THREE.Vector3().fromBufferAttribute(position!, v).applyMatrix4(mesh.matrixWorld),
      normal: new THREE.Vector3().fromBufferAttribute(normal!, v),
      edge: mask?.getX(v) ?? 0,
      cavity: mask?.getY(v) ?? 0,
      ground: mask?.getZ(v) ?? 0,
      dust: mask?.getW(v) ?? 0,
    }
  })
  return Array.from({ length: corners.length / 3 }, (_, t) => {
    const [a, b, c] = corners.slice(t * 3, t * 3 + 3) as [(typeof corners)[0], any, any]
    const triangle = new THREE.Triangle(a.point, b.point, c.point)
    return {
      corners: [a, b, c],
      area: triangle.getArea(),
      centre: triangle.getMidpoint(new THREE.Vector3()),
    }
  })
}
type Channel = 'edge' | 'cavity' | 'ground' | 'dust'

/** Mean of a channel by area, over the triangles whose centre passes. */
function mean(mesh: THREE.Mesh, channel: Channel, at: (p: THREE.Vector3) => boolean = () => true) {
  let sum = 0
  let area = 0
  for (const face of faces(mesh).filter(({ centre }) => at(centre))) {
    sum += (face.area * face.corners.reduce((total, corner) => total + corner[channel], 0)) / 3
    area += face.area
  }
  expect(area).toBeGreaterThan(0)
  return sum / area
}
const areaOf = (mesh: THREE.Mesh) => faces(mesh).reduce((sum, { area }) => sum + area, 0)
const peak = (mesh: THREE.Mesh, channel: Channel) =>
  Math.max(...faces(mesh).flatMap(({ corners }) => corners.map((corner) => corner[channel])))

/** Whether a point is this far (m) from every edge of a cube of this half size. */
const inside = (half: number, gap: number) => (p: THREE.Vector3) =>
  p.toArray().filter((v) => Math.abs(v) < half - gap).length >= 2

describe('worn edges', () => {
  // From a razor bevel to a chamfer nobody would call an edge on a screen.
  for (const radius of [0.003, 0.01, 0.03, 0.08])
    test(`a round of ${radius * 100} cm wears and the faces it joins stay clean`, () => {
      const mesh = new THREE.Mesh(new RoundedBoxGeometry(0.8, 0.8, 0.8, 4, radius), steel())
      applyHardSurfaceWeathering(mesh, only('edge'))
      const round = (p: THREE.Vector3) =>
        p.toArray().filter((v) => Math.abs(v) > 0.4 - radius * 0.9).length >= 2
      expect(mean(mesh, 'edge', round)).toBeGreaterThan(0.3)
      expect(mean(mesh, 'edge', inside(0.4, radius + 0.03))).toBeLessThan(0.02)
    })

  test('a corner without a bevel gets a worn border of its own', () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), steel())
    applyHardSurfaceWeathering(mesh, only('edge'))
    expect(peak(mesh, 'edge')).toBeGreaterThan(0.8)
    expect(mean(mesh, 'edge', inside(0.4, 0.03))).toBeLessThan(0.02)
  })

  test('the smooth side of a pipe is a shape, not an edge', () => {
    const geometry = new THREE.CylinderGeometry(0.12, 0.12, 1, 32)
    const mesh = new THREE.Mesh(geometry, steel())
    applyHardSurfaceWeathering(mesh, only('edge'))
    expect(mean(mesh, 'edge', (p) => Math.abs(p.y) < 0.45)).toBeLessThan(0.1)
    expect(peak(mesh, 'edge')).toBeGreaterThan(0.8)
  })

  test('the flat cap of an arch shows no trace of how it was cut into triangles', () => {
    const shape = new THREE.Shape().absarc(0, 0, 0.6, 0, Math.PI, false)
    shape.holes.push(new THREE.Path().absarc(0, 0.02, 0.4, 0.1, Math.PI - 0.1, false))
    const options = { depth: 0.1, bevelSize: 0.01, bevelThickness: 0.01, curveSegments: 48 }
    const mesh = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, options), steel())
    applyHardSurfaceWeathering(mesh, only('edge'))
    const middle = (p: THREE.Vector3) => {
      const radius = Math.hypot(p.x, p.y)
      return p.z > 0.1099 && p.y > 0.1 && radius > 0.45 && radius < 0.55
    }
    expect(mean(mesh, 'edge', middle)).toBeLessThan(0.02)
    expect(peak(mesh, 'edge')).toBeGreaterThan(0.5)
  })
})

describe('dirt', () => {
  test('gathers in the joint between two parts and not in the open', () => {
    const root = new THREE.Group()
    const slab = new THREE.Mesh(new THREE.BoxGeometry(1, 0.1, 1), steel())
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.8, 0.2), steel())
    post.position.y = 0.45
    root.add(slab, post)
    applyHardSurfaceWeathering(root, only('cavity'))
    const from = (near: number, far: number) => (p: THREE.Vector3) => {
      const reach = Math.max(Math.abs(p.x), Math.abs(p.z))
      return p.y > 0.0499 && reach > near && reach < far
    }
    expect(mean(slab, 'cavity', from(0.1, 0.12))).toBeGreaterThan(0.25)
    expect(mean(slab, 'cavity', from(0.25, 0.5))).toBeLessThan(0.02)
    expect(mean(post, 'cavity', (p) => p.y > 0.3)).toBeLessThan(0.02)
  })

  test('climbs from the foot of the whole build, not of each mesh', () => {
    const root = new THREE.Group()
    const [low, high] = [0.5, 1.5].map((y) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.6, 1, 0.6), steel())
      mesh.position.y = y
      root.add(mesh)
      return mesh
    }) as [THREE.Mesh, THREE.Mesh]
    applyHardSurfaceWeathering(root, only('ground'))
    // Two triangles a side could hold no gradient: the bake cuts them where it needs one.
    expect(mean(low, 'ground', (p) => p.y < 0.06)).toBeGreaterThan(0.7)
    expect(mean(low, 'ground', (p) => p.y > 0.35)).toBeLessThan(0.02)
    expect(peak(high, 'ground')).toBe(0)
  })

  test('settles on what looks up, however the part is turned', () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), steel())
    mesh.rotation.z = Math.PI
    applyHardSurfaceWeathering(new THREE.Group().add(mesh), only('dust'))
    expect(mean(mesh, 'dust', (p) => p.y > 0.199)).toBeGreaterThan(0.9)
    expect(mean(mesh, 'dust', (p) => p.y < 0.19)).toBe(0)
  })
})

describe('the build it ages', () => {
  test('keeps its material, slots, vertex colours, groups and shape', () => {
    const geometry = new THREE.BoxGeometry(0.6, 0.4, 0.5)
    const colors = new Float32Array(geometry.getAttribute('position').count * 3).fill(0.25)
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    const materials = Array.from({ length: 6 }, (_, i) =>
      steel({ name: `slot_${i}`, map: new THREE.Texture(), vertexColors: true }),
    )
    const before = materials.map((material) => JSON.stringify(material.toJSON()))
    const mesh = new THREE.Mesh(geometry, materials)
    const area = areaOf(mesh)
    const root = new THREE.Group().add(mesh)
    expect(applyHardSurfaceWeathering(root, 'painted-machinery')).toBe(root)

    expect(mesh.material).toEqual(materials)
    expect(materials.map((material) => JSON.stringify(material.toJSON()))).toEqual(before)
    expect(new Set(mesh.geometry.getAttribute('color').array)).toEqual(new Set([0.25]))
    expect(mesh.geometry.groups.map(({ materialIndex }) => materialIndex)).toEqual([
      0, 1, 2, 3, 4, 5,
    ])
    expect(mesh.geometry.groups.reduce((sum, { count }) => sum + count, 0)).toBe(
      mesh.geometry.index!.count,
    )
    // Each cut lies in its own flat face: same area, same box, and UVs that still follow the place.
    expect(areaOf(mesh)).toBeCloseTo(area, 6)
    mesh.geometry.computeBoundingBox()
    expect(mesh.geometry.boundingBox!.getSize(new THREE.Vector3()).toArray()).toEqual(
      new THREE.Vector3(0.6, 0.4, 0.5).toArray().map((v) => expect.closeTo(v, 6)) as any,
    )
    const [position, uv, normal] = ['position', 'uv', 'normal'].map((name) =>
      mesh.geometry.getAttribute(name),
    ) as THREE.BufferAttribute[]
    for (let v = 0; v < position!.count; v++) {
      if (normal!.getZ(v) < 0.99) continue
      expect(uv!.getX(v)).toBeCloseTo(position!.getX(v) / 0.6 + 0.5, 5)
      expect(uv!.getY(v)).toBeCloseTo(position!.getY(v) / 0.4 + 0.5, 5)
    }
  })

  test('grows by a bounded number of triangles', () => {
    const root = new THREE.Group()
    for (let i = 0; i < 40; i++) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.05, 1), steel())
      mesh.position.set((i % 8) * 0.31, Math.floor(i / 8) * 0.06, 0)
      root.add(mesh)
    }
    applyHardSurfaceWeathering(root)
    const total = root.children.reduce((sum, mesh) => sum + faces(mesh as THREE.Mesh).length, 0)
    expect(total).toBeLessThan(12_000)
  })

  test('leaves glass, lamps, cut-outs and helpers alone', () => {
    const box = () => new RoundedBoxGeometry(0.2, 0.2, 0.2, 2, 0.01)
    const spared = [
      new THREE.Mesh(box(), steel({ transparent: true, opacity: 0.3 })),
      new THREE.Mesh(box(), steel({ alphaTest: 0.5 })),
      new THREE.Mesh(box(), steel({ emissive: 0xffaa44 })),
      new THREE.Mesh(box(), steel({ name: 'slot_glass' })),
      new THREE.Mesh(box(), new THREE.MeshPhysicalMaterial({ transmission: 1 })),
      Object.assign(new THREE.Mesh(box(), steel()), { name: 'cut:wall' }),
      Object.assign(new THREE.Mesh(box(), steel()), { name: 'collider' }),
    ]
    const geometries = spared.map(({ geometry }) => geometry)
    const body = new THREE.Mesh(box(), steel())
    applyHardSurfaceWeathering(new THREE.Group().add(...spared, body))
    expect(spared.map(({ geometry }) => geometry)).toEqual(geometries)
    for (const mesh of spared) expect(maskOf(mesh)).toBeUndefined()
    expect(maskOf(body)).toBeDefined()
  })

  test('every preset marks it, and an unknown one is named', () => {
    for (const id of Object.keys(HARD_SURFACE_WEATHERING_PRESETS)) {
      const mesh = new THREE.Mesh(new RoundedBoxGeometry(0.4, 0.4, 0.4, 3, 0.01), steel())
      applyHardSurfaceWeathering(mesh, id as 'aged-brass')
      for (const channel of ['edge', 'ground', 'dust'] as const)
        expect(peak(mesh, channel)).toBeGreaterThan(0.1)
    }
    expect(() => applyHardSurfaceWeathering(new THREE.Group(), 'rust' as 'aged-brass')).toThrow(
      /Unknown weathering preset "rust"\. Use one of: industrial-metal/,
    )
  })
})

describe('in a GLB', () => {
  const script = `export default function build({ THREE, lib }) {
    const g = new THREE.Group()
    const box = new lib.RoundedBoxGeometry(0.4, 0.4, 0.4, 3, 0.01)
    g.add(new THREE.Mesh(box, new THREE.MeshStandardMaterial({ color: 0x334455, name: 'slot_body' })))
    return lib.applyHardSurfaceWeathering(g, 'painted-machinery')
  }`
  const load = async (glb: ArrayBuffer) => {
    const { scene } = await new GLTFLoader().parseAsync(glb, '')
    const mesh = scene.getObjectByProperty('isMesh', true) as THREE.Mesh
    return { mesh, mask: maskOf(mesh) }
  }

  test('the mask comes back from GLTFExporter and GLTFLoader byte for byte', async () => {
    // The compiler supplies GLTFExporter's FileReader in a headless runtime.
    await compileGeometryScript({ code: script })
    const mesh = new THREE.Mesh(new RoundedBoxGeometry(0.4, 0.4, 0.4, 3, 0.01), steel())
    applyHardSurfaceWeathering(mesh, 'aged-brass')
    const baked = maskOf(mesh)
    expect(new Set(baked.array).size).toBeGreaterThan(10)

    const glb = (await new GLTFExporter().parseAsync(mesh, { binary: true })) as ArrayBuffer
    const length = new DataView(glb).getUint32(12, true)
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, length)))
    const accessor = json.accessors[json.meshes[0].primitives[0].attributes._WEATHERING]
    expect(accessor).toMatchObject({ type: 'VEC4', componentType: 5121, normalized: true })

    const { mask } = await load(glb)
    expect(mask.normalized).toBe(true)
    expect(mask.itemSize).toBe(4)
    expect(mask.count).toBe(baked.count)
    const bytes = (attribute: THREE.BufferAttribute) =>
      Array.from({ length: attribute.count * 4 }, (_, i) =>
        Math.round(attribute.getComponent(i >> 2, i & 3) * 255),
      )
    expect(bytes(mask)).toEqual(Array.from(baked.array))
  })

  test('a script reaches the bake as lib.applyHardSurfaceWeathering and its mask is compiled', async () => {
    const { glb, diagnostics } = await compileGeometryScript({ code: script })
    expect(diagnostics).toEqual([])
    const { mesh, mask } = await load(glb)
    expect((mesh.material as THREE.Material).name).toBe('slot_body')
    expect(mesh.geometry.getAttribute('color')).toBeUndefined()
    expect(mask.normalized).toBe(true)
    expect(mask.count).toBe(mesh.geometry.getAttribute('position').count)
    for (const channel of ['edge', 'ground', 'dust'] as const)
      expect(peak(mesh, channel)).toBeGreaterThan(0.5)
  })
})
