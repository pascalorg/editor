import { describe, expect, test } from 'bun:test'
import {
  CylinderGeometry,
  DoubleSide,
  Group,
  type Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  Raycaster,
  Vector3,
} from 'three'
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { compileGeometryScript } from './compile'
import { isGenusComponentBacked, isThinMesh } from './visual-lod-coverage'
import { hasUnbackedTopologicalOpenings } from './visual-lod-raycheck'
import { encodeVisualLods } from './visual-lods'

async function tierScene(
  result: Awaited<ReturnType<typeof compileGeometryScript>>,
  tier: 'lod0' | 'lod1' | 'lod2',
): Promise<Object3D> {
  const loader = new GLTFLoader()
  if (tier === 'lod0') return (await loader.parseAsync(result.glb, '')).scene
  const spec = result.manifest.lods![tier]
  if (spec.kind === 'mesh') {
    return (await loader.parseAsync(result.sidecars![spec.artifact]!, '')).scene
  }
  if (spec.kind === 'reuse' && spec.level === 1 && tier === 'lod2') {
    return tierScene(result, 'lod1')
  }
  return (await loader.parseAsync(result.glb, '')).scene
}

function countBlocked(
  scene: Object3D,
  rays: readonly [Vector3, Vector3][],
  far = Infinity,
): number {
  let blocked = 0
  for (const [origin, dir] of rays) {
    if (new Raycaster(origin, dir, 0, far).intersectObject(scene, true).length > 0) blocked++
  }
  return blocked
}

test('P1-1: InstancedMesh preserves all 135 openings regardless of scale order or 64/8 caps', async () => {
  const bigRays: [Vector3, Vector3][] = []
  for (let i = 0; i < 15; i++) {
    for (let j = 0; j < 9; j++) {
      bigRays.push([new Vector3(0.19 + i * 0.065, 0.14 + j * 0.09, 0.5), new Vector3(0, 0, -1)])
    }
  }
  expect(bigRays.length).toBe(135)
  const makeCode = (ks: number[], doubleSide: boolean) => `export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
    const big = new T.Path()
    big.moveTo(-0.76, 0.3); big.lineTo(-0.36, 0.3); big.lineTo(-0.36, 0.7); big.lineTo(-0.76, 0.7); big.closePath()
    s.holes.push(big)
    for (let i = 0; i < 15; i++) for (let j = 0; j < 9; j++) {
      const cx = 0.19 + i * 0.065, cy = 0.14 + j * 0.09, r = 0.006, h = new T.Path()
      h.moveTo(cx - r, cy - r); h.lineTo(cx + r, cy - r); h.lineTo(cx + r, cy + r); h.lineTo(cx - r, cy + r); h.closePath()
      s.holes.push(h)
    }
    const g = new T.ShapeGeometry(s); g.scale(1 / 16, 1 / 16, 1 / 16)
    const mat = new T.MeshStandardMaterial({ side: ${doubleSide ? 'T.DoubleSide' : 'T.FrontSide'} })
    mat.name = 'slot_metal'
    const ks = ${JSON.stringify(ks)}
    const im = new T.InstancedMesh(g, mat, ks.length)
    let q = 0
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i]
      const x = k === 16 ? 0 : (q++ % 2 === 0 ? -1 : 1) * (1.6 - (1.2 * k) / 16)
      const y = k === 16 ? 0 : Math.floor((q - 1) / 2) * 0.15
      im.setMatrixAt(i, new T.Matrix4().makeScale(k, k, k).setPosition(x, y, 0))
    }
    return im
  }`

  const small8 = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85]
  const configs: [number[], boolean][] = [
    [[16, ...small8], false],
    [[...small8, 16], false],
    [[...small8, 16], true],
    [[...Array<number>(64).fill(0.25), 16], false],
    [[...Array<number>(299).fill(0.25), 16], false],
  ]
  for (const [ks, ds] of configs) {
    const res = await compileGeometryScript({ code: makeCode(ks, ds), lodPolicy: 'auto' })
    for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
      expect(countBlocked(await tierScene(res, tier), bigRays)).toBe(0)
    }
  }

  const nonUniformCode = `export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
    const big = new T.Path()
    big.moveTo(-0.76, 0.3); big.lineTo(-0.36, 0.3); big.lineTo(-0.36, 0.7); big.lineTo(-0.76, 0.7); big.closePath()
    s.holes.push(big)
    for (let i = 0; i < 15; i++) for (let j = 0; j < 9; j++) {
      const cx = 0.19 + i * 0.065, cy = 0.14 + j * 0.09, r = 0.006, h = new T.Path()
      h.moveTo(cx - r, cy - r); h.lineTo(cx + r, cy - r); h.lineTo(cx + r, cy + r); h.lineTo(cx - r, cy + r); h.closePath()
      s.holes.push(h)
    }
    const g = new T.ShapeGeometry(s); g.scale(1 / 16, 1, 1)
    const mat = new T.MeshStandardMaterial(); mat.name = 'slot_metal'
    const specs = [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1]
    const im = new T.InstancedMesh(g, mat, specs.length + 1)
    specs.forEach((sx, k) =>
      im.setMatrixAt(k, new T.Matrix4().makeScale(sx, 0.5 + k * 0.05, 1).setPosition((k % 2 ? 1 : -1) * 2, k * 0.15, 0)),
    )
    im.setMatrixAt(specs.length, new T.Matrix4().makeScale(16, 1, 1))
    return im
  }`
  const nuRes = await compileGeometryScript({ code: nonUniformCode, lodPolicy: 'auto' })
  for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
    expect(countBlocked(await tierScene(nuRes, tier), bigRays)).toBe(0)
  }
})

describe('a plate backing 75% of the panel leaves the exposed oblique tunnels open', () => {
  const makePartialCode = (
    holeHalf: number,
    shear: number,
    merged: boolean,
    unmodifiedGrid = false,
    includeBig400 = false,
  ) => `export function build({ THREE: T, lib }) {
    const s = new T.Shape()
    s.moveTo(-1, -0.5); s.lineTo(1, -0.5); s.lineTo(1, 0.5); s.lineTo(-1, 0.5); s.closePath()
    if (${includeBig400}) {
      const big = new T.Path()
      big.moveTo(-0.7, -0.2); big.lineTo(-0.3, -0.2); big.lineTo(-0.3, 0.2); big.lineTo(-0.7, 0.2); big.closePath()
      s.holes.push(big)
    }
    for (let r = 0; r < 6; r++) for (let c = 0; c < 21; c++) {
      const x = ${unmodifiedGrid} ? -0.8 + c * 0.08 : 0.56 + c * 0.02
      const y = -0.3 + r * 0.12, d = ${holeHalf}, h = new T.Path()
      h.moveTo(x - d, y - d); h.lineTo(x + d, y - d); h.lineTo(x + d, y + d); h.lineTo(x - d, y + d); h.closePath()
      s.holes.push(h)
    }
    let g = new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: 2 })
    const pos = g.getAttribute('position')
    for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) + ${shear} * (pos.getZ(i) - 0.02))
    pos.needsUpdate = true
    const plate = new T.BoxGeometry(1.5, 1, 0.02).translate(-0.25, 0, 0.05)
    const mat = new T.MeshStandardMaterial(); mat.name = 'slot_metal'
    if (${merged}) return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([g, plate.toNonIndexed()]), mat)
    const grp = new T.Group(); grp.add(new T.Mesh(g, mat), new T.Mesh(plate, mat)); return grp
  }`

  const raysFor = (shear: number, unmodifiedGrid: boolean): [Vector3, Vector3][] => {
    const dir = new Vector3(shear, 0, 1).normalize()
    const rays: [Vector3, Vector3][] = []
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 21; c++) {
        const x = unmodifiedGrid ? -0.8 + c * 0.08 : 0.56 + c * 0.02
        if (unmodifiedGrid && x <= 0.5) continue
        const ox = x + shear * 0.01
        rays.push([new Vector3(ox, 0.2 + r * 0.12, 0).addScaledVector(dir, -0.2), dir])
      }
    }
    return rays
  }

  test.each([
    [0.002, 0.2, true, false, false],
    [0.002, 0.2, false, false, false],
    [0.006, 0.4, true, false, false],
    [0.002, 0.2, true, true, false],
    [0.002, 0.2, true, false, true],
  ] as const)(
    'half-width %f, shear %f, merged=%p, original grid=%p, large hole=%p',
    async (holeHalf, shear, merged, unmod, big) => {
      const res = await compileGeometryScript({
        code: makePartialCode(holeHalf, shear, merged, unmod, big),
        lodPolicy: 'auto',
      })
      expect(res.manifest.lods?.lod2.kind).toBe('reuse')
      const rays = raysFor(shear, unmod)
      expect(rays.length).toBe(unmod ? 24 : 126)
      for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
        expect(countBlocked(await tierScene(res, tier), rays)).toBe(0)
      }
    },
  )
})

describe('oblique tunnels remain open across material groups, scales and GLB reload', () => {
  const obDir = new Vector3(0.2, 0, 1).normalize()
  const baseRays: [Vector3, Vector3][] = []
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 21; c++) {
      baseRays.push([
        new Vector3(-0.8 + c * 0.08, 0.2 + r * 0.12, 0).addScaledVector(obDir, -0.2),
        obDir,
      ])
    }
  }
  const makeMultiMatCode = (steps: number, scaleA: number, scaleB: number, splitGroup: boolean) =>
    `export function build({ THREE: T }) {
      const s = new T.Shape()
      s.moveTo(-1, -0.5); s.lineTo(1, -0.5); s.lineTo(1, 0.5); s.lineTo(-1, 0.5); s.closePath()
      for (let r = 0; r < 6; r++) for (let c = 0; c < 21; c++) {
        const x = -0.8 + c * 0.08, y = -0.3 + r * 0.12, h = new T.Path()
        h.moveTo(x - 0.002, y - 0.002); h.lineTo(x + 0.002, y - 0.002); h.lineTo(x + 0.002, y + 0.002); h.lineTo(x - 0.002, y + 0.002); h.closePath()
        s.holes.push(h)
      }
      let g = new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: ${steps} })
      const pos = g.getAttribute('position')
      for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) + 0.2 * (pos.getZ(i) - 0.02))
      pos.needsUpdate = true
      g.scale(${scaleA}, ${scaleA}, ${scaleA})
      const mat = new T.MeshStandardMaterial(); mat.name = 'slot_metal'
      const inner = new T.MeshStandardMaterial(); inner.name = 'slot_inner'
      if (${splitGroup}) {
        const caps = g.clone(); caps.clearGroups(); caps.setDrawRange(g.groups[0].start, g.groups[0].count)
        const walls = g.clone(); walls.clearGroups(); walls.setDrawRange(g.groups[1].start, g.groups[1].count)
        const grp = new T.Group(); grp.add(new T.Mesh(caps, mat), new T.Mesh(walls, inner)); return grp
      }
      const m = new T.Mesh(g, [mat, inner]); m.scale.setScalar(${scaleB}); return m
    }`

  test.each([
    [2, 1 / 16, 16, false],
    [2, 1, 1, false],
    [2, 1000, 1, false],
    [4, 1, 1, false],
    [2, 1, 1, true],
  ] as const)(
    '%i steps, geometry scale %f, mesh scale %f, separate groups=%p',
    async (steps, scaleA, scaleB, splitGroup) => {
      const res = await compileGeometryScript({
        code: makeMultiMatCode(steps, scaleA, scaleB, splitGroup),
        lodPolicy: 'auto',
      })
      expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
      const factor = scaleA * scaleB
      const rays: [Vector3, Vector3][] =
        factor === 1 ? baseRays : baseRays.map(([o, d]) => [o.clone().multiplyScalar(factor), d])
      for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
        expect(countBlocked(await tierScene(res, tier), rays)).toBe(0)
      }
      if (steps === 2 && scaleA === 1 && !splitGroup) {
        const exporter = new GLTFExporter()
        const encode = (root: Object3D) =>
          new Promise<ArrayBuffer>((resolve, reject) =>
            exporter.parse(root, (b) => resolve(b as ArrayBuffer), reject, { binary: true }),
          )
        const reloaded = await encodeVisualLods(
          res.glb,
          [],
          encode,
          async (b) => `h_${b.byteLength}`,
          [],
        )
        expect(reloaded.lods.lod2).toEqual({ kind: 'reuse', level: 1 })
      }
    },
  )
})

test('solid panels with molding keep a mesh proxy for grouped and separate materials', async () => {
  const solidMoldingMultiGroup = await compileGeometryScript({
    code: `export function build({ THREE: T, lib }) {
      const panel = new T.BoxGeometry(2.4, 1, 0.06, 3, 3, 3).toNonIndexed()
      const s = new T.Shape(); s.moveTo(-1.1, -0.4); s.lineTo(1.1, -0.4); s.lineTo(1.1, 0.4); s.lineTo(-1.1, 0.4); s.closePath()
      const h = new T.Path(); h.moveTo(-1.0, -0.3); h.lineTo(1.0, -0.3); h.lineTo(1.0, 0.3); h.lineTo(-1.0, 0.3); h.closePath()
      s.holes.push(h)
      const frame = new T.ExtrudeGeometry(s, { depth: 0.02, bevelEnabled: false }).translate(0, 0, 0.03).toNonIndexed()
      const merged = lib.BufferGeometryUtils.mergeGeometries([panel, frame], true)
      const m1 = new T.MeshStandardMaterial(); m1.name = 'slot_panel'
      const m2 = new T.MeshStandardMaterial(); m2.name = 'slot_trim'
      return new T.Mesh(merged, [m1, m2])
    }`,
    lodPolicy: 'auto',
  })
  expect(solidMoldingMultiGroup.manifest.lods?.lod2.kind).toBe('mesh')

  const solidMoldingMulti = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const panel = new T.BoxGeometry(2.4, 1, 0.06, 3, 3, 3)
      const s = new T.Shape(); s.moveTo(-1.1, -0.4); s.lineTo(1.1, -0.4); s.lineTo(1.1, 0.4); s.lineTo(-1.1, 0.4); s.closePath()
      const h = new T.Path(); h.moveTo(-1.0, -0.3); h.lineTo(1.0, -0.3); h.lineTo(1.0, 0.3); h.lineTo(-1.0, 0.3); h.closePath()
      s.holes.push(h)
      const frame = new T.ExtrudeGeometry(s, { depth: 0.02, bevelEnabled: false }).translate(0, 0, 0.03)
      const m1 = new T.MeshStandardMaterial(); m1.name = 'slot_panel'
      const m2 = new T.MeshStandardMaterial(); m2.name = 'slot_trim'
      const grp = new T.Group(); grp.add(new T.Mesh(panel, m1), new T.Mesh(frame, m2)); return grp
    }`,
    lodPolicy: 'auto',
  })
  expect(solidMoldingMulti.manifest.lods?.lod2.kind).toBe('mesh')
})

test('P1-4: child order never overwrites shared world matrix during opening raycheck', async () => {
  const cylRays: [Vector3, Vector3][] = []
  for (let x = 0; x < 64; x++) {
    for (let y = 0; y < 12; y++) {
      if (x % 4 !== 0 || y % 3 !== 1) continue
      const th = ((x + 0.5) / 64) * Math.PI * 2
      cylRays.push([
        new Vector3(-1 + Math.sin(th) * 0.92, 1 - (y + 0.5) / 12, Math.cos(th) * 0.92),
        new Vector3(-Math.sin(th), 0, -Math.cos(th)),
      ])
    }
  }
  expect(cylRays.length).toBe(64)
  const makePairCode = (perfFirst: boolean) => `export function build({ THREE: T }) {
    const g = new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false)
    const idx = Array.from(g.index.array), kept = [], te = 64 * 12 * 6
    for (let x = 0; x < 64; x++) for (let y = 0; y < 12; y++) {
      if (x % 4 === 0 && y % 3 === 1) continue
      const o = (x * 12 + y) * 6; for (let k = 0; k < 6; k++) kept.push(idx[o + k])
    }
    for (let i = te; i < idx.length; i++) kept.push(idx[i])
    g.clearGroups(); g.setIndex(kept)
    const m1 = new T.MeshStandardMaterial({ side: T.DoubleSide }); m1.name = 'slot_perf'
    const m2 = new T.MeshStandardMaterial(); m2.name = 'slot_solid'
    const perf = new T.Mesh(g, m1); perf.position.x = -1
    const solid = new T.Mesh(new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false), m2); solid.position.x = 1
    const grp = new T.Group(); if (${perfFirst}) grp.add(perf, solid); else grp.add(solid, perf); return grp
  }`

  for (const perfFirst of [true, false]) {
    const res = await compileGeometryScript({ code: makePairCode(perfFirst), lodPolicy: 'auto' })
    expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
    for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
      expect(countBlocked(await tierScene(res, tier), cylRays, 0.62)).toBe(0)
    }

    const g = new CylinderGeometry(0.6, 0.6, 1, 64, 12, false)
    const idx = Array.from(g.index!.array)
    const kept: number[] = []
    const te = 64 * 12 * 6
    for (let x = 0; x < 64; x++) {
      for (let y = 0; y < 12; y++) {
        if (x % 4 === 0 && y % 3 === 1) continue
        const o = (x * 12 + y) * 6
        for (let k = 0; k < 6; k++) kept.push(idx[o + k]!)
      }
    }
    for (let i = te; i < idx.length; i++) kept.push(idx[i]!)
    g.clearGroups()
    g.setIndex(kept)
    const perf = new Mesh(g, new MeshStandardMaterial({ side: DoubleSide }))
    perf.position.x = -1
    const solid = new Mesh(new CylinderGeometry(0.6, 0.6, 1, 64, 12, false))
    solid.position.x = 1
    const grp = new Group()
    if (perfFirst) grp.add(perf, solid)
    else grp.add(solid, perf)
    grp.updateMatrixWorld(true)
    const cache = new Map()
    const orderedAll = perfFirst ? [perf, solid] : [solid, perf]
    expect(
      hasUnbackedTopologicalOpenings([perf], orderedAll, cache, isThinMesh, (cm, cg, b) =>
        isGenusComponentBacked(cm, cg, b, cache),
      ),
    ).toBe(true)
    // Assert exact Matrix4 world untouched if caller inspects it later.
    expect((perf.matrixWorld as Matrix4).elements[12]).toBe(-1)
  }

  const solidControl = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const m = new T.MeshStandardMaterial(); m.name = 'slot_solid'
      const c = new T.Mesh(new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false), m); c.position.x = -1
      const c2 = new T.Mesh(new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false), m); c2.position.x = 1
      const g = new T.Group(); g.add(c, c2); return g
    }`,
    lodPolicy: 'auto',
  })
  expect(countBlocked(await tierScene(solidControl, 'lod0'), cylRays, 0.62)).toBe(64)
})

test('a 5,000-fold scale compensation preserves the six tunnels with and without instancing', async () => {
  const obDir = new Vector3(0.2, 0, 1).normalize()
  const col6Rays: [Vector3, Vector3][] = Array.from({ length: 6 }, (_, r) => [
    new Vector3(0, 0.5 + (r - 2.5) * 0.12, 0).addScaledVector(obDir, -0.2),
    obDir,
  ])
  for (const instanced of [false, true]) {
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T }) {
        const s = new T.Shape(); s.moveTo(-1, -0.5); s.lineTo(1, -0.5); s.lineTo(1, 0.5); s.lineTo(-1, 0.5); s.closePath()
        for (let r = 0; r < 6; r++) {
          const y = (r - 2.5) * 0.12, h = new T.Path()
          h.moveTo(-0.002, y - 0.002); h.lineTo(0.002, y - 0.002); h.lineTo(0.002, y + 0.002); h.lineTo(-0.002, y + 0.002); h.closePath(); s.holes.push(h)
        }
        const g = new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: 2 })
        const pos = g.getAttribute('position'); for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) + 0.2 * (pos.getZ(i) - 0.02)); pos.needsUpdate = true
        g.scale(1, 1 / 5000, 1)
        const m = new T.MeshStandardMaterial(); m.name = 'slot_metal'
        if (${instanced}) { const im = new T.InstancedMesh(g, m, 1); im.setMatrixAt(0, new T.Matrix4().makeScale(1, 5000, 1)); return im }
        const mesh = new T.Mesh(g, m); mesh.scale.y = 5000; return mesh
      }`,
      lodPolicy: 'auto',
    })
    for (const tier of ['lod0', 'lod1', 'lod2'] as const)
      expect(countBlocked(await tierScene(res, tier), col6Rays)).toBe(0)
  }
})

describe('oblique tunnels through scaled and subdivided meshes', () => {
  const obDir = new Vector3(0.2, 0, 1).normalize()
  const ob126Rays: [Vector3, Vector3][] = []
  for (let r = 0; r < 6; r++)
    for (let c = 0; c < 21; c++)
      ob126Rays.push([
        new Vector3(-0.8 + c * 0.08, 0.2 + r * 0.12, 0).addScaledVector(obDir, -0.2),
        obDir,
      ])
  test('a 1e-6 mesh scale preserves all 126 holes', async () => {
    const tinyComp = await compileGeometryScript({
      code: `export function build({ THREE: T }) {
      const s = new T.Shape(); s.moveTo(-1, -0.5); s.lineTo(1, -0.5); s.lineTo(1, 0.5); s.lineTo(-1, 0.5); s.closePath()
      for (let r = 0; r < 6; r++) for (let c = 0; c < 21; c++) {
        const x = -0.8 + c * 0.08, y = -0.3 + r * 0.12, h = new T.Path()
        h.moveTo(x - 0.002, y - 0.002); h.lineTo(x + 0.002, y - 0.002); h.lineTo(x + 0.002, y + 0.002); h.lineTo(x - 0.002, y + 0.002); h.closePath(); s.holes.push(h)
      }
      const g = new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: 2 })
      const pos = g.getAttribute('position'); for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) + 0.2 * (pos.getZ(i) - 0.02)); pos.needsUpdate = true
      g.scale(1e6, 1e6, 1e6); const m = new T.MeshStandardMaterial(); m.name = 'slot_metal'
      const mesh = new T.Mesh(g, m); mesh.scale.setScalar(1e-6); return mesh
    }`,
      lodPolicy: 'auto',
    })
    for (const tier of ['lod0', 'lod1', 'lod2'] as const)
      expect(countBlocked(await tierScene(tinyComp, tier), ob126Rays)).toBe(0)
  })

  test.each([
    [2, 'multi'],
    [2, 'separate'],
    [8, 'multi'],
  ] as const)(
    'eight-point seams keep all openings at %i steps with %s groups',
    async (steps, mode) => {
      const res = await compileGeometryScript({
        code: `export function build({ THREE: T }) {
        const s = new T.Shape(); s.moveTo(-1, -0.5); s.lineTo(1, -0.5); s.lineTo(1, 0.5); s.lineTo(-1, 0.5); s.closePath()
        for (let r = 0; r < 6; r++) for (let c = 0; c < 21; c++) {
          const x = -0.8 + c * 0.08, y = -0.3 + r * 0.12, d = 0.002, h = new T.Path()
          h.moveTo(x - d, y - d); h.lineTo(x, y - d); h.lineTo(x + d, y - d); h.lineTo(x + d, y); h.lineTo(x + d, y + d); h.lineTo(x, y + d); h.lineTo(x - d, y + d); h.lineTo(x - d, y); h.closePath()
          s.holes.push(h)
        }
        const g = new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: ${steps} })
        const pos = g.getAttribute('position'); for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) + 0.2 * (pos.getZ(i) - 0.02)); pos.needsUpdate = true
        const mat = new T.MeshStandardMaterial(); mat.name = 'slot_metal'; const inner = new T.MeshStandardMaterial(); inner.name = 'slot_inner'
        if ('${mode}' === 'separate') {
          const caps = g.clone(); caps.clearGroups(); caps.setDrawRange(g.groups[0].start, g.groups[0].count)
          const walls = g.clone(); walls.clearGroups(); walls.setDrawRange(g.groups[1].start, g.groups[1].count)
          const grp = new T.Group(); grp.add(new T.Mesh(caps, mat), new T.Mesh(walls, inner)); return grp
        }
        return new T.Mesh(g, [mat, inner])
      }`,
        lodPolicy: 'auto',
      })
      expect(res.manifest.lods?.lod2.kind).toBe('reuse')
      for (const tier of ['lod0', 'lod1', 'lod2'] as const)
        expect(countBlocked(await tierScene(res, tier), ob126Rays)).toBe(0)
    },
  )
})

test.each([512, 1000])(
  'instance order preserves holes with a local scale of %i',
  async (localScale) => {
    const bigRays: [Vector3, Vector3][] = []
    for (let i = 0; i < 15; i++)
      for (let j = 0; j < 9; j++)
        bigRays.push([new Vector3(0.19 + i * 0.065, 0.14 + j * 0.09, 0.5), new Vector3(0, 0, -1)])
    const small8 = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85]
    for (const ks of [
      [16, ...small8],
      [...small8, 16],
    ]) {
      const res = await compileGeometryScript({
        code: `export function build({ THREE: T }) {
          const s = new T.Shape(); s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
          const big = new T.Path(); big.moveTo(-0.76, 0.3); big.lineTo(-0.36, 0.3); big.lineTo(-0.36, 0.7); big.lineTo(-0.76, 0.7); big.closePath(); s.holes.push(big)
          for (let i = 0; i < 15; i++) for (let j = 0; j < 9; j++) {
            const cx = 0.19 + i * 0.065, cy = 0.14 + j * 0.09, r = 0.006, h = new T.Path()
            h.moveTo(cx - r, cy - r); h.lineTo(cx + r, cy - r); h.lineTo(cx + r, cy + r); h.lineTo(cx - r, cy + r); h.closePath(); s.holes.push(h)
          }
          const g = new T.ShapeGeometry(s); g.scale(${localScale}, ${localScale}, 1)
          const mat = new T.MeshStandardMaterial(); mat.name = 'slot_metal'
          const ks = ${JSON.stringify(ks)}; const im = new T.InstancedMesh(g, mat, ks.length); let q = 0
          for (let i = 0; i < ks.length; i++) {
            const k = ks[i], x = k === 16 ? 0 : (q++ % 2 === 0 ? -1 : 1) * (1.6 - (1.2 * k) / 16), y = k === 16 ? 0 : Math.floor((q - 1) / 2) * 0.15
            im.setMatrixAt(i, new T.Matrix4().makeScale(k / (16 * ${localScale}), k / (16 * ${localScale}), 1).setPosition(x, y, 0))
          }
          return im
        }`,
        lodPolicy: 'auto',
      })
      for (const tier of ['lod0', 'lod1', 'lod2'] as const)
        expect(countBlocked(await tierScene(res, tier), bigRays)).toBe(0)
    }
  },
)

test('a detached backing leaves the slanted holes open for both material sides', async () => {
  const p14Dir = new Vector3(0.24, 0, 1).normalize()
  const p14Rays: [Vector3, Vector3][] = Array.from({ length: 6 }, (_, r) => [
    new Vector3(0.492, 0.2 + r * 0.12, -0.019).addScaledVector(p14Dir, -0.2),
    p14Dir,
  ])
  for (const [merged, ds] of [
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ] as const) {
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T, lib }) {
        const s = new T.Shape(); s.moveTo(-1, -0.5); s.lineTo(1, -0.5); s.lineTo(1, 0.5); s.lineTo(-1, 0.5); s.closePath()
        for (let r = 0; r < 6; r++) {
          const h = new T.Path(); h.moveTo(0.486, -0.3 + r * 0.12 - 0.006); h.lineTo(0.498, -0.3 + r * 0.12 - 0.006); h.lineTo(0.498, -0.3 + r * 0.12 + 0.006); h.lineTo(0.486, -0.3 + r * 0.12 + 0.006); h.closePath(); s.holes.push(h)
        }
        const g = new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: 6 })
        const plate = new T.BoxGeometry(1.5, 1, 0.004).translate(-0.25, 0, 0.076)
        const mat = new T.MeshStandardMaterial({ side: ${ds ? 'T.DoubleSide' : 'T.FrontSide'} }); mat.name = 'slot_metal'
        if (${merged}) return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([g, plate.toNonIndexed()]), mat)
        const grp = new T.Group(); grp.add(new T.Mesh(g, mat), new T.Mesh(plate, mat)); return grp
      }`,
      lodPolicy: 'auto',
    })
    expect(res.manifest.lods?.lod2.kind).toBe('reuse')
    for (const tier of ['lod0', 'lod1', 'lod2'] as const)
      expect(countBlocked(await tierScene(res, tier), p14Rays)).toBe(0)
  }
})
