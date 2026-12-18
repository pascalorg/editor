import { expect, test } from 'bun:test'
import {
  CylinderGeometry,
  InstancedMesh,
  Matrix4,
  MeshStandardMaterial,
  type Object3D,
  Raycaster,
  Vector3,
} from 'three'
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { compileGeometryScript } from './compile'
import { meshRepresentativeMatrices } from './visual-lod-axes'
import { encodeVisualLods } from './visual-lods'

const loader = new GLTFLoader()
const exporter = new GLTFExporter()

const codec = {
  encode: async (root: Object3D) => {
    const bytes = await exporter.parseAsync(root, { binary: true })
    if (!(bytes instanceof ArrayBuffer)) throw new Error('Expected binary GLB')
    return bytes
  },
  hash: async (bytes: ArrayBuffer) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
}

async function tierScene(
  res: { glb: ArrayBuffer; manifest: { lods?: any }; sidecars?: Record<string, ArrayBuffer> },
  tier: 'lod0' | 'lod1' | 'lod2',
) {
  const lods = res.manifest.lods
  const bytes =
    tier === 'lod0' || !lods
      ? res.glb
      : lods[tier].kind === 'mesh'
        ? res.sidecars![lods[tier].artifact]!
        : tier === 'lod2' &&
            lods.lod2.kind === 'reuse' &&
            lods.lod2.level === 1 &&
            lods.lod1.kind === 'mesh'
          ? res.sidecars![lods.lod1.artifact]!
          : res.glb
  const sc = (await loader.parseAsync(bytes, '')).scene
  sc.updateMatrixWorld(true)
  return sc
}

function countBlocked(sc: Object3D, rays: readonly [Vector3, Vector3][], far = Infinity) {
  const rc = new Raycaster()
  rc.far = far
  return rays.filter(([o, d]) => {
    rc.set(o, d)
    return rc.intersectObject(sc, true).length > 0
  }).length
}

test('Astra #17 P1-1: 4km 2.5mm holes and 200m 0.15x12mm slits stay open on scripted and static paths', async () => {
  const mkScreen = (halfW: number, rx: number, ry: number) => `export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-${halfW}, 0); s.lineTo(${halfW}, 0); s.lineTo(${halfW}, 1); s.lineTo(-${halfW}, 1); s.closePath()
    for (let i = 0; i < 15; i++) for (let j = 0; j < 9; j++) {
      const cx = 0.19 + i * 0.065, cy = 0.14 + j * 0.09, h = new T.Path()
      h.moveTo(cx - ${rx}, cy - ${ry}); h.lineTo(cx + ${rx}, cy - ${ry})
      h.lineTo(cx + ${rx}, cy + ${ry}); h.lineTo(cx - ${rx}, cy + ${ry}); h.closePath()
      s.holes.push(h)
    }
    return new T.Mesh(new T.ShapeGeometry(s), new T.MeshStandardMaterial({ side: T.DoubleSide }))
  }`

  const holeRays: [Vector3, Vector3][] = []
  for (let i = 0; i < 15; i++) {
    for (let j = 0; j < 9; j++) {
      holeRays.push([new Vector3(0.19 + i * 0.065, 0.14 + j * 0.09, 1), new Vector3(0, 0, -1)])
    }
  }

  for (const [halfW, rx, ry] of [
    [2000, 0.00125, 0.00125],
    [100, 0.000075, 0.006],
  ] as const) {
    const code = mkScreen(halfW, rx, ry)
    const solidCtrl: [Vector3, Vector3][] = [
      [new Vector3(-halfW * 0.25, 0.5, 1), new Vector3(0, 0, -1)],
    ]
    const res = await compileGeometryScript({ code, lodPolicy: 'auto' })
    for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(res, tier)
      expect(countBlocked(sc, holeRays)).toBe(0)
      expect(countBlocked(sc, solidCtrl)).toBe(1)
    }
    const raw = await compileGeometryScript({ code })
    const st = await encodeVisualLods(raw.glb, [], codec.encode, codec.hash)
    const stRes = { glb: raw.glb, manifest: { lods: st.lods }, sidecars: st.sidecars }
    for (const tier of ['lod1', 'lod2'] as const) {
      const sc = await tierScene(stRes, tier)
      expect(countBlocked(sc, holeRays)).toBe(0)
      expect(countBlocked(sc, solidCtrl)).toBe(1)
    }
  }
})

test('Astra #17 P1-2: 2.4m panel with 135 concave U-shaped apertures stays open while backed U control meshes', async () => {
  const uCode = `export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
    for (let i = 0; i < 15; i++) for (let j = 0; j < 9; j++) {
      const cx = 0.19 + i * 0.065, cy = 0.14 + j * 0.09, h = new T.Path()
      h.moveTo(cx - 0.014, cy - 0.014); h.lineTo(cx + 0.014, cy - 0.014)
      h.lineTo(cx + 0.014, cy + 0.014); h.lineTo(cx + 0.008, cy + 0.014)
      h.lineTo(cx + 0.008, cy - 0.008); h.lineTo(cx - 0.008, cy - 0.008)
      h.lineTo(cx - 0.008, cy + 0.014); h.lineTo(cx - 0.014, cy + 0.014); h.closePath()
      s.holes.push(h)
    }
    return new T.Mesh(new T.ShapeGeometry(s), new T.MeshStandardMaterial({ side: T.DoubleSide }))
  }`
  const baseRays: [Vector3, Vector3][] = []
  const leftRays: [Vector3, Vector3][] = []
  const rightRays: [Vector3, Vector3][] = []
  const tongueRays: [Vector3, Vector3][] = []
  for (let i = 0; i < 15; i++) {
    for (let j = 0; j < 9; j++) {
      const cx = 0.19 + i * 0.065,
        cy = 0.14 + j * 0.09
      baseRays.push([new Vector3(cx, cy - 0.011, 1), new Vector3(0, 0, -1)])
      leftRays.push([new Vector3(cx - 0.011, cy + 0.005, 1), new Vector3(0, 0, -1)])
      rightRays.push([new Vector3(cx + 0.011, cy + 0.005, 1), new Vector3(0, 0, -1)])
      tongueRays.push([new Vector3(cx, cy + 0.005, 1), new Vector3(0, 0, -1)])
    }
  }
  const uRes = await compileGeometryScript({ code: uCode, lodPolicy: 'auto' })
  expect(uRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
    const sc = await tierScene(uRes, tier)
    expect(countBlocked(sc, baseRays)).toBe(0)
    expect(countBlocked(sc, leftRays)).toBe(0)
    expect(countBlocked(sc, rightRays)).toBe(0)
    expect(countBlocked(sc, tongueRays)).toBe(135)
  }

  const singleU = (
    backZPlate: string,
    leftOpenOnly: boolean,
  ) => `export function build({ THREE: T }) {
    const s = new T.Shape(); s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
    const h = new T.Path()
    h.moveTo(-0.3, 0.2); h.lineTo(0.3, 0.2); h.lineTo(0.3, 0.8); h.lineTo(0.2, 0.8)
    h.lineTo(0.2, 0.3); h.lineTo(-0.2, 0.3); h.lineTo(-0.2, 0.8); h.lineTo(-0.3, 0.8); h.closePath()
    s.holes.push(h)
    const front = new T.Mesh(new T.ShapeGeometry(s), new T.MeshStandardMaterial({ side: T.DoubleSide }))
    const grp = new T.Group(); grp.add(front); ${backZPlate}; return grp
    void ${leftOpenOnly}
  }`
  const backedFull = await compileGeometryScript({
    code: singleU(
      'const p = new T.Mesh(new T.BoxGeometry(2.4, 1, 0.02), new T.MeshStandardMaterial()); p.position.set(0, 0.5, -0.01); grp.add(p)',
      false,
    ),
    lodPolicy: 'auto',
  })
  expect(backedFull.manifest.lods?.lod2.kind).toBe('mesh')

  const backedPartial = await compileGeometryScript({
    code: singleU(
      'const p = new T.Mesh(new T.BoxGeometry(1.4, 1, 0.02), new T.MeshStandardMaterial()); p.position.set(0.5, 0.5, -0.01); grp.add(p)',
      true,
    ),
    lodPolicy: 'auto',
  })
  expect(backedPartial.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  expect(
    countBlocked(await tierScene(backedPartial, 'lod2'), [
      [new Vector3(-0.25, 0.55, 1), new Vector3(0, 0, -1)],
    ]),
  ).toBe(0)
})

test('Astra #17 P1-3: curved perforated cylinder w/ 4mm or 9-tab decoy keeps holes open, sealed cylinder keeps LOD2 mesh', async () => {
  const mkCylWithTabs = (tabsExpr: string) => `export function build({ THREE: T, lib }) {
    const g = new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false).translate(0, 0.5, 0)
    const idx = Array.from(g.index.array), kept = [], te = 64 * 12 * 6
    for (let x = 0; x < 64; x++) for (let y = 0; y < 12; y++) {
      if (x % 4 === 0 && y % 3 === 1) continue
      const o = (x * 12 + y) * 6; for (let k = 0; k < 6; k++) kept.push(idx[o + k])
    }
    for (let i = te; i < idx.length; i++) kept.push(idx[i])
    g.clearGroups(); g.setIndex(kept)
    const tabs = []
    for (let x = 0; x < 64; x++) for (let y = 0; y < 12; y++) {
      if (x % 4 !== 0 || y % 3 !== 1) continue
      const th = ((x + 0.5) / 64) * Math.PI * 2, yc = 1 - (y + 0.5) / 12
      ${tabsExpr}
    }
    const shell = new T.Mesh(g, new T.MeshStandardMaterial({ side: T.DoubleSide }))
    const tabMesh = new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(tabs), new T.MeshStandardMaterial())
    const grp = new T.Group(); grp.add(shell, tabMesh); return grp
  }`

  const offCenterRays: [Vector3, Vector3][] = []
  const centerRays: [Vector3, Vector3][] = []
  for (let x = 0; x < 64; x++) {
    for (let y = 0; y < 12; y++) {
      if (x % 4 !== 0 || y % 3 !== 1) continue
      const th = ((x + 0.5) / 64) * Math.PI * 2
      const yc = 1 - (y + 0.5) / 12
      const offTh = th + 0.015
      offCenterRays.push([
        new Vector3(Math.sin(offTh) * 0.9, yc + 0.018, Math.cos(offTh) * 0.9),
        new Vector3(-Math.sin(offTh), 0, -Math.cos(offTh)),
      ])
      centerRays.push([
        new Vector3(Math.sin(th) * 0.9, yc, Math.cos(th) * 0.9),
        new Vector3(-Math.sin(th), 0, -Math.cos(th)),
      ])
    }
  }

  for (const expr of [
    `tabs.push(new T.BoxGeometry(0.004, 0.004, 0.002).rotateY(th).translate(Math.sin(th)*0.5993, yc, Math.cos(th)*0.5993).toNonIndexed())`,
    `for (const dt of [-0.018, 0, 0.018]) for (const dy of [-0.02, 0, 0.02]) {
      const a = th + dt
      tabs.push(new T.BoxGeometry(0.002, 0.002, 0.002).rotateY(a).translate(Math.sin(a)*0.5993, yc + dy, Math.cos(a)*0.5993).toNonIndexed())
    }`,
  ]) {
    const res = await compileGeometryScript({ code: mkCylWithTabs(expr), lodPolicy: 'auto' })
    expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
    for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(res, tier)
      expect(countBlocked(sc, offCenterRays, 0.4)).toBe(0)
      expect(countBlocked(sc, centerRays, 0.4)).toBe(64)
    }
  }

  const sealedCyl = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false).translate(0, 0.5, 0)
      const idx = Array.from(g.index.array), kept = [], te = 64 * 12 * 6
      for (let x = 0; x < 64; x++) for (let y = 0; y < 12; y++) {
        if (x % 4 === 0 && y % 3 === 1) continue
        const o = (x * 12 + y) * 6; for (let k = 0; k < 6; k++) kept.push(idx[o + k])
      }
      for (let i = te; i < idx.length; i++) kept.push(idx[i])
      g.clearGroups(); g.setIndex(kept)
      const outer = new T.Mesh(g, new T.MeshStandardMaterial({ side: T.DoubleSide }))
      const inner = new T.Mesh(new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false).translate(0, 0.5, 0), new T.MeshStandardMaterial())
      const grp = new T.Group(); grp.add(outer, inner); return grp
    }`,
    lodPolicy: 'auto',
  })
  expect(sealedCyl.manifest.lods?.lod2.kind).toBe('mesh')
  expect(countBlocked(await tierScene(sealedCyl, 'lod2'), offCenterRays, 0.4)).toBe(64)
})

test('Astra #17 P1-4: 40m panel w/ 8x8mm or 4x4mm open corner stays open while full-sealed 40m keeps LOD2 mesh', async () => {
  const mk40m = (backCode: string) => `export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-20, 0); s.lineTo(20, 0); s.lineTo(20, 1); s.lineTo(-20, 1); s.closePath()
    const h = new T.Path()
    h.moveTo(-0.006, 0.494); h.lineTo(0.006, 0.494); h.lineTo(0.006, 0.506); h.lineTo(-0.006, 0.506); h.closePath()
    s.holes.push(h)
    const panel = new T.Mesh(new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false }).translate(0, 0, -0.02), new T.MeshStandardMaterial())
    const grp = new T.Group(); grp.add(panel); ${backCode}; return grp
  }`

  const res8mm = await compileGeometryScript({
    code: mk40m(
      `const b1 = new T.Mesh(new T.BoxGeometry(40, 0.498, 0.004, 120, 3, 1), new T.MeshStandardMaterial()); b1.position.set(0, 0.249, 0.022)
       const b2 = new T.Mesh(new T.BoxGeometry(19.998, 0.502, 0.004), new T.MeshStandardMaterial()); b2.position.set(-10.001, 0.749, 0.022)
       grp.add(b1, b2)`,
    ),
    lodPolicy: 'auto',
  })
  expect(res8mm.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
    const sc = await tierScene(res8mm, tier)
    expect(countBlocked(sc, [[new Vector3(0.002, 0.502, 0.2), new Vector3(0, 0, -1)]])).toBe(0)
    expect(countBlocked(sc, [[new Vector3(-0.004, 0.496, 0.2), new Vector3(0, 0, -1)]])).toBe(1)
  }

  const res4mm = await compileGeometryScript({
    code: mk40m(
      `const b1 = new T.Mesh(new T.BoxGeometry(40, 0.502, 0.004, 120, 3, 1), new T.MeshStandardMaterial()); b1.position.set(0, 0.251, 0.022)
       const b2 = new T.Mesh(new T.BoxGeometry(20.002, 0.498, 0.004), new T.MeshStandardMaterial()); b2.position.set(-9.999, 0.751, 0.022)
       grp.add(b1, b2)`,
    ),
    lodPolicy: 'auto',
  })
  expect(res4mm.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
    const sc = await tierScene(res4mm, tier)
    expect(countBlocked(sc, [[new Vector3(0.004, 0.504, 0.2), new Vector3(0, 0, -1)]])).toBe(0)
    expect(countBlocked(sc, [[new Vector3(-0.004, 0.496, 0.2), new Vector3(0, 0, -1)]])).toBe(1)
  }

  const resFull = await compileGeometryScript({
    code: mk40m(
      `const b = new T.Mesh(new T.BoxGeometry(40, 1, 0.004, 120, 3, 1), new T.MeshStandardMaterial()); b.position.set(0, 0.5, 0.022); grp.add(b)`,
    ),
    lodPolicy: 'auto',
  })
  expect(resFull.manifest.lods?.lod2.kind).toBe('mesh')
})

test('Astra #17 P1-5: 2048 Y-rotated transparent/opaque and non-uniform cylinders stay bounded well under timeout', async () => {
  const mkIm = (nonUniform: boolean) => {
    const im = new InstancedMesh(
      new CylinderGeometry(0.1, 0.1, 1, 24, 1),
      new MeshStandardMaterial(),
      2048,
    )
    const mat = new Matrix4()
    for (let i = 0; i < 2048; i++) {
      mat.makeRotationY(i * 0.013)
      if (nonUniform) mat.scale(new Vector3(1 + 0.001 * i, 1, 1))
      mat.setPosition((i % 64) * 0.35, 0.5, Math.floor(i / 64) * 0.35)
      im.setMatrixAt(i, mat)
    }
    im.updateMatrixWorld(true)
    return im
  }
  expect(meshRepresentativeMatrices(mkIm(false))?.length).toBe(1)
  expect(meshRepresentativeMatrices(mkIm(true))).toBeNull()

  const mkRot = (
    segX: number,
    segY: number,
    transparent: boolean,
    nonUniform: boolean,
  ) => `export function build({ THREE: T }) {
    const g = new T.CylinderGeometry(0.1, 0.1, 1, ${segX}, ${segY})
    const m = new T.MeshStandardMaterial({ transparent: ${transparent}, opacity: ${transparent ? 0.5 : 1} })
    const im = new T.InstancedMesh(g, m, 2048), mat = new T.Matrix4()
    for (let i = 0; i < 2048; i++) {
      mat.makeRotationY(i * 0.013)
      if (${nonUniform}) mat.scale(new T.Vector3(1 + 0.001 * i, 1, 1))
      mat.setPosition((i % 64) * 0.35, 0.5, Math.floor(i / 64) * 0.35)
      im.setMatrixAt(i, mat)
    }
    return im
  }`

  const t0 = performance.now()
  const rTrans = await compileGeometryScript({ code: mkRot(24, 1, true, false), lodPolicy: 'auto' })
  expect(performance.now() - t0).toBeLessThan(2000)
  expect(rTrans.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })

  const t1 = performance.now()
  await compileGeometryScript({ code: mkRot(24, 1, false, false), lodPolicy: 'auto' })
  expect(performance.now() - t1).toBeLessThan(5000)

  const t2 = performance.now()
  await compileGeometryScript({ code: mkRot(48, 8, false, false), lodPolicy: 'auto' })
  expect(performance.now() - t2).toBeLessThan(5000)

  const t3 = performance.now()
  const rNonUnif = await compileGeometryScript({
    code: mkRot(24, 1, false, true),
    lodPolicy: 'auto',
  })
  expect(performance.now() - t3).toBeLessThan(5000)
  expect(rNonUnif.manifest.lods?.lod1).toEqual({ kind: 'reuse', level: 0 })
})
