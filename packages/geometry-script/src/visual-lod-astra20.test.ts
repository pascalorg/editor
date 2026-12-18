import { expect, test } from 'bun:test'
import { BoxGeometry, ExtrudeGeometry, type Group, Mesh, Raycaster, Shape, Vector3 } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { compileGeometryScript, runAutoLodPass } from './index'
import { SOLID_MAX_ENC } from './visual-lod-backing'
import { preservesMeshOpenings } from './visual-lod-openings'

const loader = new GLTFLoader()

async function decodeTier(glb: ArrayBuffer) {
  const { scene } = await loader.parseAsync(glb, '')
  scene.updateMatrixWorld(true)
  return scene
}

function blockedCount(scene: Group, rays: Raycaster[]) {
  return rays.filter((r) => r.intersectObject(scene, true).length > 0).length
}

function squareShellCode(reverse = false) {
  return `export function build({ THREE: T, lib }) {
    const parts = [new T.CylinderGeometry(0.5, 0.5, 1, 16, 8, true).rotateX(Math.PI / 2)]
    for (const i of [${reverse ? '1, 0' : '0, 1'}]) {
      parts.push(new T.RingGeometry(0.014, 0.5, 16).translate(0, 0, 0.5).rotateY(i * Math.PI))
    }
    const g = lib.BufferGeometryUtils.mergeGeometries(parts), p = g.attributes.position
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i)
      if (Math.hypot(x, y) < 0.4) continue
      const a = Math.atan2(y, x) + Math.PI / 16, q = Math.PI / 2, mid = (Math.floor(a / q) + 0.5) * q
      const b = mid + 0.04 * (a - mid)
      p.setXY(i, 0.5 * Math.cos(b), 0.5 * Math.sin(b))
    }
    const m = new T.MeshStandardMaterial({ side: T.DoubleSide }); m.name = 'slot_shell'
    return new T.Mesh(g, m)
  }`
}

function slottedWallCode(depth: number) {
  return `export function build({ THREE: T, lib }) {
    const parts = []
    for (const s of [-1, 1]) {
      parts.push(new T.BoxGeometry(0.97, 1, ${depth}, 80, 1, 1).translate(s * 0.515, 0.5, 0))
      parts.push(new T.BoxGeometry(0.06, 0.47, ${depth}, 1, 80, 1).translate(0, 0.5 + s * 0.265, 0))
    }
    const m = new T.MeshStandardMaterial(); m.name = 'slot_wall'
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), m)
  }`
}

function overlappingCylsCode(count: number, inst: number) {
  return `export function build({ THREE: T, lib }) {
    const pieces = []
    for (let i = 0; i < ${count}; i++) {
      const r = 0.2 + i * 0.003
      pieces.push(new T.CylinderGeometry(r, r, 1, 32, 1).translate(i * 0.006, 0, 0).toNonIndexed())
    }
    const m = new T.MeshStandardMaterial(); m.name = 'slot_pipes'
    const g = lib.BufferGeometryUtils.mergeGeometries(pieces)
    if (${inst} === 1) return new T.Mesh(g, m)
    const mesh = new T.InstancedMesh(g, m, 2)
    mesh.setMatrixAt(1, new T.Matrix4().makeScale(1.05, 1, 1).setPosition(1, 0, 0))
    return mesh
  }`
}

function apertureRays(y: number, solidX: number) {
  const open = [
    [-0.005, y - 0.005],
    [0.005, y - 0.005],
    [-0.005, y + 0.005],
    [0.005, y + 0.005],
    [0, y],
  ].map(([rx, ry]) => new Raycaster(new Vector3(rx, ry, 1), new Vector3(0, 0, -1)))
  const solid = [new Raycaster(new Vector3(solidX, y, 1), new Vector3(0, 0, -1))]
  return { open, solid }
}

test('Astra #20 P1-1: clustered-corner shells stay open while aligned lathes keep LOD2 proxies', async () => {
  const centerY = 0.5 * Math.sin(Math.PI / 4 + (0.04 * 3 * Math.PI) / 16)
  const { open, solid } = apertureRays(centerY, -0.13)
  for (const reverse of [false, true]) {
    const res = await compileGeometryScript({
      code: squareShellCode(reverse),
      lodPolicy: 'auto',
    })
    expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
    const glb1 =
      res.manifest.lods?.lod1.kind === 'mesh'
        ? res.sidecars![res.manifest.lods.lod1.artifact]!
        : res.glb
    for (const sc of [await decodeTier(res.glb), await decodeTier(glb1)]) {
      expect(blockedCount(sc, open)).toBe(0)
      expect(blockedCount(sc, solid)).toBe(1)
    }
    const st = await runAutoLodPass(await decodeTier(res.glb), res.glb, { lodPolicy: 'auto' })
    expect(st?.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  }

  for (const code of [
    `export function build({ THREE: T }) {
      const g = new T.Group(), oak = new T.MeshStandardMaterial(); oak.name = 'slot_oak'
      const pts = [new T.Vector2(0.01,0),new T.Vector2(0.38,0),new T.Vector2(0.36,0.06),new T.Vector2(0.14,0.14),new T.Vector2(0.1,0.42),new T.Vector2(0.16,0.68),new T.Vector2(0.01,0.72)]
      g.add(new T.Mesh(new T.LatheGeometry(pts, 48), oak))
      const top = new T.Mesh(new T.CylinderGeometry(0.62, 0.62, 0.05, 64, 4), oak); top.position.y = 0.745; g.add(top)
      return g
    }`,
    `export function build({ THREE: T }) {
      const oak = new T.MeshStandardMaterial(); oak.name = 'slot_oak'
      const pts = [
        new T.Vector2(0.01, 0), new T.Vector2(0.38, 0), new T.Vector2(0.34, 0.05),
        new T.Vector2(0.14, 0.18), new T.Vector2(0.11, 0.42), new T.Vector2(0.16, 0.68),
        new T.Vector2(0.28, 0.72), new T.Vector2(0.68, 0.72), new T.Vector2(0.69, 0.76),
        new T.Vector2(0.01, 0.76),
      ]
      return new T.Mesh(new T.LatheGeometry(pts, 48), oak)
    }`,
    `export function build({ THREE: T }) {
      return new T.Mesh(new T.CylinderGeometry(0.25, 0.25, 3, 32), new T.MeshStandardMaterial())
    }`,
  ]) {
    const res = await compileGeometryScript({ code, lodPolicy: 'auto' })
    expect(res.manifest.lods?.lod2.kind).toBe('mesh')
  }
})

test('Astra #20 P1-2: 60x60mm through-hole stays open in both 20mm and 200mm solid walls', async () => {
  expect(SOLID_MAX_ENC).toBe(0)
  const { open, solid } = apertureRays(0.5, -0.13)
  for (const depth of [0.02, 0.2]) {
    const res = await compileGeometryScript({ code: slottedWallCode(depth), lodPolicy: 'auto' })
    expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
    const glb1 =
      res.manifest.lods?.lod1.kind === 'mesh'
        ? res.sidecars![res.manifest.lods.lod1.artifact]!
        : res.glb
    for (const sc of [await decodeTier(res.glb), await decodeTier(glb1)]) {
      expect(blockedCount(sc, open)).toBe(0)
      expect(blockedCount(sc, solid)).toBe(1)
    }
    const st = await runAutoLodPass(await decodeTier(res.glb), res.glb, { lodPolicy: 'auto' })
    expect(st?.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  }
})

test('Astra #20 P1-3 (1 instance): 48 overlapping cylinders stay bounded <5s with static replay parity', async () => {
  const t0 = performance.now()
  const res = await compileGeometryScript({
    code: overlappingCylsCode(48, 1),
    lodPolicy: 'auto',
  })
  expect(performance.now() - t0).toBeLessThan(5000)
  expect(res.manifest.lods?.lod1).toEqual({ kind: 'reuse', level: 0 })
  const st = await runAutoLodPass(await decodeTier(res.glb), res.glb, { lodPolicy: 'auto' })
  expect(st?.lods?.lod2).toEqual(res.manifest.lods?.lod2)
}, 10_000)

test('Astra #20 P1-3 (2 instances): 48 overlapping cylinders stay bounded and deterministic across replays', async () => {
  const t0 = performance.now()
  const res = await compileGeometryScript({
    code: overlappingCylsCode(48, 2),
    lodPolicy: 'auto',
  })
  expect(performance.now() - t0).toBeLessThan(8000)
  expect(res.manifest.lods?.lod1).toEqual({ kind: 'reuse', level: 0 })
  const st = await runAutoLodPass(await decodeTier(res.glb), res.glb, { lodPolicy: 'auto' })
  expect(st?.lods?.lod2).toEqual(res.manifest.lods?.lod2)
}, 15_000)

test('Astra #20 P2-1: preservesSolidComponents rejects missing rotated/concave components with nearby pin', () => {
  for (const extraCount of [63, 511, 4094, 4095]) {
    const rest = Array.from({ length: extraCount }, (_, i) =>
      new BoxGeometry(0.004, 0.004, 0.002).translate(
        0.02 + (i % 64) * 0.011,
        0.02 + Math.floor(i / 64) * 0.011,
        0,
      ),
    )
    for (const d of [0.004, 0.0022]) {
      const tab = new BoxGeometry(0.004, 0.004, 0.002).rotateZ(Math.PI / 4)
      const pin = new BoxGeometry(0.0009, 0.0009, 0.0019).translate(d, d, 0)
      const srcA = new Mesh(mergeGeometries([tab, pin, ...rest]))
      const srcB = new Mesh(mergeGeometries([tab, pin, ...rest]))
      const dropped = new Mesh(mergeGeometries([pin, ...rest]))
      const kept = new Mesh(mergeGeometries([tab, pin, ...rest]))
      expect(preservesMeshOpenings(srcA, dropped)).toBe(false)
      expect(preservesMeshOpenings(srcB, kept)).toBe(extraCount <= 4094)
    }
  }

  // Concave L-bracket with a disjoint pin seated inside the hollow of the L's OBB
  const s = new Shape()
  s.moveTo(0, 0)
  s.lineTo(0.01, 0)
  s.lineTo(0.01, 0.002)
  s.lineTo(0.002, 0.002)
  s.lineTo(0.002, 0.01)
  s.lineTo(0, 0.01)
  s.closePath()
  const bracket = new ExtrudeGeometry(s, { depth: 0.002, bevelEnabled: false }).toNonIndexed()
  const hollowPin = new BoxGeometry(0.001, 0.001, 0.002)
    .translate(0.006, 0.006, 0.001)
    .toNonIndexed()
  const extra = new BoxGeometry(0.004, 0.004, 0.002).translate(0.03, 0, 0).toNonIndexed()
  const srcConcave = new Mesh(mergeGeometries([bracket, hollowPin, extra]))
  const candMissingBracket = new Mesh(mergeGeometries([hollowPin, extra]))
  expect(preservesMeshOpenings(srcConcave, candMissingBracket)).toBe(false)
})

test('Astra #20 P2-2: dense spheres produce deterministic LOD2 tiers across repeated compilations', async () => {
  for (const [segW, expectMesh] of [
    [152, true],
    [160, false],
  ] as const) {
    const code = `export function build({ THREE: T }) {
        const m = new T.MeshStandardMaterial(); m.name = 'slot_ball'
        return new T.Mesh(new T.SphereGeometry(1, ${segW}, 96), m)
      }`
    const r0 = await compileGeometryScript({ code, lodPolicy: 'auto' })
    const r1 = await compileGeometryScript({ code, lodPolicy: 'auto' })
    if (expectMesh) {
      expect(r0.manifest.lods?.lod2.kind).toBe('mesh')
      if (r0.manifest.lods?.lod2.kind === 'mesh') {
        expect(r0.manifest.lods.lod2.cost?.storedTriangles).toBe(12)
      }
    } else {
      expect(r0.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
    }
    expect(r1.manifest.lods).toEqual(r0.manifest.lods)
  }
}, 25_000)

test('Astra #20 A1 invariant: rings keeps 1,100t LOD1 mesh with front+sides slots and reuse LOD2', async () => {
  const rings = `export function build({ THREE: T, lib }) {
    const group = new T.Group()
    for (let j = 0; j < 2; j++) {
      const m = new T.MeshStandardMaterial()
      m.name = j ? 'slot_sides' : 'slot_front'
      const pieces = Array.from({ length: 15 }, (_, i) =>
        new T.TorusGeometry(0.09, 0.025, 6, 9).translate((i % 8) * 0.3, Math.floor(i / 8) * 0.21, j * 0.45),
      )
      const g = lib.BufferGeometryUtils.mergeGeometries(pieces).deleteAttribute('uv')
      group.add(new T.Mesh(g, m))
    }
    return group
  }`
  const rr = await compileGeometryScript({ code: rings })
  expect(rr.manifest.lods?.lod1.kind).toBe('mesh')
  if (rr.manifest.lods?.lod1.kind === 'mesh') {
    expect(rr.manifest.lods.lod1.cost?.storedTriangles).toBe(1100)
    expect([...rr.manifest.lods.lod1.slotIds].sort()).toEqual(['front', 'sides'])
  }
  expect(rr.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
})
