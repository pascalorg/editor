import { expect, test } from 'bun:test'
import { CylinderGeometry, Raycaster, Vector3 } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { compileGeometryScript } from './compile'
import { weldBoundaryVertices } from './visual-lod-probes'
import { extractMeshTopology } from './visual-lod-topology'

const loader = new GLTFLoader()

async function tierScene(
  res: Awaited<ReturnType<typeof compileGeometryScript>>,
  tier: 'lod0' | 'lod1' | 'lod2',
) {
  const bytes =
    tier === 'lod0'
      ? res.glb
      : res.manifest.lods![tier].kind === 'mesh'
        ? res.sidecars![(res.manifest.lods![tier] as { artifact: string }).artifact]!
        : tier === 'lod2' &&
            res.manifest.lods!.lod2.kind === 'reuse' &&
            res.manifest.lods!.lod2.level === 1 &&
            res.manifest.lods!.lod1.kind === 'mesh'
          ? res.sidecars![(res.manifest.lods!.lod1 as { artifact: string }).artifact]!
          : res.glb
  const sc = (await loader.parseAsync(bytes, '')).scene
  sc.updateMatrixWorld(true)
  return sc
}

function countBlocked(
  sc: Awaited<ReturnType<typeof tierScene>>,
  rays: [Vector3, Vector3][],
  far = Infinity,
) {
  const rc = new Raycaster()
  rc.far = far
  return rays.filter(([o, d]) => {
    rc.set(o, d)
    return rc.intersectObject(sc, true).length > 0
  }).length
}

test('Astra #14/#15 P1-1: compensated 1e-10..1e-30 and 1e30 cylinders preserve all 64 openings while solids block 64/64', async () => {
  const perfRays: [Vector3, Vector3][] = []
  const solidRays: [Vector3, Vector3][] = []
  for (let x = 0; x < 64; x++) {
    for (let y = 0; y < 12; y++) {
      if (x % 4 !== 0 || y % 3 !== 1) continue
      const th = ((x + 0.5) / 64) * Math.PI * 2
      const py = 1 - (y + 0.5) / 12
      perfRays.push([
        new Vector3(-1 + Math.sin(th) * 0.92, py, Math.cos(th) * 0.92),
        new Vector3(-Math.sin(th), 0, -Math.cos(th)),
      ])
      solidRays.push([
        new Vector3(1 + Math.sin(th) * 0.92, py, Math.cos(th) * 0.92),
        new Vector3(-Math.sin(th), 0, -Math.cos(th)),
      ])
    }
  }
  const gTiny = new CylinderGeometry(0.6, 0.6, 1, 64, 12, false)
  const gIdx = Array.from(gTiny.index!.array),
    gKept: number[] = [],
    te = 64 * 12 * 6
  for (let x = 0; x < 64; x++) {
    for (let y = 0; y < 12; y++) {
      if (x % 4 === 0 && y % 3 === 1) continue
      const o = (x * 12 + y) * 6
      for (let k = 0; k < 6; k++) gKept.push(gIdx[o + k]!)
    }
  }
  for (let i = te; i < gIdx.length; i++) gKept.push(gIdx[i]!)
  gTiny.clearGroups()
  gTiny.setIndex(gKept)
  gTiny.scale(1e-30, 1e-30, 1e-30)
  expect(extractMeshTopology(gTiny).holeProbes.length).toBe(64)

  for (const s of [1e-10, 1e-20, 1e-30, 1e30]) {
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T }) {
        const g = new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false)
        const idx = Array.from(g.index.array), kept = [], te = 64 * 12 * 6
        for (let x = 0; x < 64; x++) for (let y = 0; y < 12; y++) {
          if (x % 4 === 0 && y % 3 === 1) continue
          const o = (x * 12 + y) * 6; for (let k = 0; k < 6; k++) kept.push(idx[o + k])
        }
        for (let i = te; i < idx.length; i++) kept.push(idx[i])
        g.clearGroups(); g.setIndex(kept); g.scale(${s}, ${s}, ${s})
        const perf = new T.Mesh(g, new T.MeshStandardMaterial({ side: T.FrontSide }))
        perf.scale.setScalar(${1 / s}); perf.position.x = -1
        const solid = new T.Mesh(new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false), new T.MeshStandardMaterial())
        solid.position.x = 1
        const grp = new T.Group(); grp.add(perf, solid); return grp
      }`,
      lodPolicy: 'auto',
    })
    for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(res, tier)
      expect(countBlocked(sc, perfRays, 0.62)).toBe(0)
      expect(countBlocked(sc, solidRays, 0.62)).toBe(64)
    }
  }
})

test('Astra #14/#15 P1-2: Float32-distinct Gram cases and near-collinear instances never collapse representatives', async () => {
  const cases = [
    [0.08333 / 512, 1.000001, 0.083335 / 512, 1, true],
    [0.08333 / 512, 1.000001, 0.083335 / 512, 1, false],
    [0.08333 / 512, 1.00001, 0.08334 / 512, 1, true],
  ] as const
  for (const [smallXY, smallZ, bigXY, bigZ, ninthLast] of cases) {
    expect(Math.fround(smallXY)).not.toBe(Math.fround(bigXY))
    expect(Math.fround(smallZ)).not.toBe(Math.fround(bigZ))
    const s9 = bigXY * 512
    const holeRays: [Vector3, Vector3][] = []
    for (let i = 0; i < 15; i++) {
      for (let j = 0; j < 9; j++) {
        holeRays.push([
          new Vector3((0.19 + i * 0.065) * s9, (0.14 + j * 0.09) * s9, 0.5),
          new Vector3(0, 0, -1),
        ])
      }
    }
    const solidRays: [Vector3, Vector3][] = [
      [new Vector3(-1.0 * s9, 0.5 * s9, 0.5), new Vector3(0, 0, -1)],
      [new Vector3(-0.1 * s9, 0.5 * s9, 0.5), new Vector3(0, 0, -1)],
      [new Vector3(0, 0.2 * s9, 0.5), new Vector3(0, 0, -1)],
      [new Vector3(0, 0.8 * s9, 0.5), new Vector3(0, 0, -1)],
    ]
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T }) {
        const s = new T.Shape(); s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
        const big = new T.Path(); big.moveTo(-0.76, 0.3); big.lineTo(-0.36, 0.3); big.lineTo(-0.36, 0.7); big.lineTo(-0.76, 0.7); big.closePath()
        s.holes.push(big)
        for (let i = 0; i < 15; i++) for (let j = 0; j < 9; j++) {
          const cx = 0.19 + i * 0.065, cy = 0.14 + j * 0.09, r = 0.006, h = new T.Path()
          h.moveTo(cx - r, cy - r); h.lineTo(cx + r, cy - r); h.lineTo(cx + r, cy + r); h.lineTo(cx - r, cy + r); h.closePath()
          s.holes.push(h)
        }
        const g = new T.ShapeGeometry(s); g.scale(512, 512, 1)
        const mat = new T.MeshStandardMaterial({ side: T.DoubleSide }); mat.name = 'slot_metal'
        const im = new T.InstancedMesh(g, mat, 9)
        const setSmall = (idx, k) => im.setMatrixAt(idx, new T.Matrix4().makeScale(${smallXY}, ${smallXY}, ${smallZ}).setPosition((k % 2 ? 1 : -1) * 1.9, 0.15 + Math.floor(k / 2) * 0.2, 0))
        const setBig = (idx) => im.setMatrixAt(idx, new T.Matrix4().makeScale(${bigXY}, ${bigXY}, ${bigZ}))
        if (${ninthLast}) { for (let k = 0; k < 8; k++) setSmall(k, k); setBig(8) }
        else { setBig(0); for (let k = 0; k < 8; k++) setSmall(k + 1, k) }
        return im
      }`,
      lodPolicy: 'auto',
    })
    expect(res.manifest.lods?.lod1.kind).toBe('reuse')
    expect(res.manifest.lods?.lod2.kind).toBe('reuse')
    for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(res, tier)
      expect(countBlocked(sc, holeRays)).toBe(0)
      expect(countBlocked(sc, solidRays)).toBe(4)
    }
  }

  for (const [order, mirrorX] of [
    [[0, 1, 2], false],
    [[2, 1, 0], false],
    [[0, 1, 2], true],
  ] as const) {
    const ncHoles: [Vector3, Vector3][] = []
    for (let i = 0; i < 15; i++) {
      for (let j = 0; j < 9; j++) {
        ncHoles.push([
          new Vector3(0.5, 0.125 * (0.14 + j * 0.09), 0.06 * (0.19 + i * 0.065)),
          new Vector3(-1, 0, 0),
        ])
      }
    }
    const ncSolids: [Vector3, Vector3][] = [
      [new Vector3(0.5, 0.06, -0.06), new Vector3(-1, 0, 0)],
      [new Vector3(0.5, 0.06, 0.0), new Vector3(-1, 0, 0)],
      [new Vector3(0.5, 0.06, 0.06), new Vector3(-1, 0, 0)],
      [new Vector3(0.5, 0.01, -0.06), new Vector3(-1, 0, 0)],
    ]
    const ncRes = await compileGeometryScript({
      code: `export function build({ THREE: T }) {
        const s = new T.Shape(); s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
        const big = new T.Path(); big.moveTo(-0.76, 0.3); big.lineTo(-0.36, 0.3); big.lineTo(-0.36, 0.7); big.lineTo(-0.76, 0.7); big.closePath()
        s.holes.push(big)
        for (let i = 0; i < 15; i++) for (let j = 0; j < 9; j++) {
          const cx = 0.19 + i * 0.065, cy = 0.14 + j * 0.09, r = 0.006, h = new T.Path()
          h.moveTo(cx - r, cy - r); h.lineTo(cx + r, cy - r); h.lineTo(cx + r, cy + r); h.lineTo(cx - r, cy + r); h.closePath()
          s.holes.push(h)
        }
        const g = new T.ShapeGeometry(s); const p = g.getAttribute('position')
        for (let i = 0; i < p.count; i++) p.setXYZ(i, 524288 * p.getY(i), 524288 * p.getY(i), 0.06 * p.getX(i))
        p.needsUpdate = true
        const mat = new T.MeshStandardMaterial({ side: T.DoubleSide }); mat.name = 'slot_metal'
        const specs = [[131072, 1.125, 0.5], [131072, 1.125, -0.5], [262144, 1, 0]]
        const im = new T.InstancedMesh(g, mat, 3)
        for (let i = 0; i < 3; i++) {
          const [k, f, z] = specs[${JSON.stringify(order)}[i]]
          im.setMatrixAt(
            i,
            new T.Matrix4()
              .makeRotationZ(1 / k)
              .scale(new T.Vector3(f, f * k, f))
              .setPosition(0, 0, z),
          )
        }
        im.scale.set(${mirrorX ? -1 : 1}, Math.pow(2, -40), 1); return im
      }`,
      lodPolicy: 'auto',
    })
    expect(ncRes.manifest.lods?.lod2.kind).toBe('reuse')
    for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(ncRes, tier)
      expect(countBlocked(sc, ncHoles)).toBe(0)
      expect(countBlocked(sc, ncSolids)).toBe(4)
    }
  }
})

test.each([
  [0.55192, 1 / 5, 0, 5, 0, false],
  [0.75, 1 / 5000, 0.1, 5000, -500, true],
  [0.75, 1 / 5000, 0.65, 5000, -3250, true],
] as const)(
  'stitched tunnels survive shear %f, wall Z %f + %f, mesh Z %f + %f and octagon=%p',
  async (shear, wzScale, wzTrans, meshZScale, meshZPos, pts8) => {
    const obDir = new Vector3(shear, 0, 1).normalize()
    const rays: [Vector3, Vector3][] = []
    for (let r = 0; r < 6; r++)
      for (let c = 0; c < 21; c++) {
        rays.push([
          new Vector3(-0.8 + c * 0.08, 0.2 + r * 0.12, 0).addScaledVector(obDir, -0.2),
          obDir,
        ])
      }
    const solidCtrl: [Vector3, Vector3][] = [
      [new Vector3(-0.92, 0.5, 0).addScaledVector(obDir, -0.2), obDir],
    ]
    const holeCode = pts8
      ? `h.moveTo(x - .002, y - .002); h.lineTo(x, y - .002); h.lineTo(x + .002, y - .002); h.lineTo(x + .002, y); h.lineTo(x + .002, y + .002); h.lineTo(x, y + .002); h.lineTo(x - .002, y + .002); h.lineTo(x - .002, y); h.closePath()`
      : `h.moveTo(x - .002, y - .002); h.lineTo(x + .002, y - .002); h.lineTo(x + .002, y + .002); h.lineTo(x - .002, y + .002); h.closePath()`
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T }) {
        const s = new T.Shape(); s.moveTo(-1, -0.5); s.lineTo(1, -0.5); s.lineTo(1, 0.5); s.lineTo(-1, 0.5); s.closePath()
        for (let r = 0; r < 6; r++) for (let c = 0; c < 21; c++) {
          const x = -0.8 + c * 0.08, y = -0.3 + r * 0.12, h = new T.Path(); ${holeCode}; s.holes.push(h)
        }
        const g = new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: 2 })
        const pos = g.getAttribute('position')
        for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) + ${shear} * (pos.getZ(i) - 0.02))
        pos.needsUpdate = true
        const mat = new T.MeshStandardMaterial(); mat.name = 'slot_metal'
        const inner = new T.MeshStandardMaterial(); inner.name = 'slot_inner'
        const caps = g.clone(); caps.clearGroups(); caps.setDrawRange(g.groups[0].start, g.groups[0].count)
        const walls = g.clone(); walls.clearGroups(); walls.setDrawRange(g.groups[1].start, g.groups[1].count)
        walls.scale(1, 1, ${wzScale}); walls.translate(0, 0, ${wzTrans})
        const wallMesh = new T.Mesh(walls, inner); wallMesh.scale.z = ${meshZScale}; wallMesh.position.z = ${meshZPos}
        const grp = new T.Group(); grp.add(new T.Mesh(caps, mat), wallMesh); return grp
      }`,
      lodPolicy: 'auto',
    })
    expect(res.manifest.lods?.lod2.kind).toBe('reuse')
    for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(res, tier)
      expect(countBlocked(sc, rays)).toBe(0)
      expect(countBlocked(sc, solidCtrl)).toBe(1)
    }
  },
)

test('both traversal orders keep the openings between 640-segment cylinder edges', async () => {
  const cylHoles: [Vector3, Vector3][] = [0, 16, 32, 48].map((x) => {
    const th = ((x + 0.5) / 64) * Math.PI * 2
    return [
      new Vector3(Math.sin(th) * 0.92, 1 - 4.5 / 12, Math.cos(th) * 0.92),
      new Vector3(-Math.sin(th), 0, -Math.cos(th)),
    ]
  })
  const cylSolids: [Vector3, Vector3][] = [8, 24, 40, 56].map((x) => {
    const th = ((x + 0.5) / 64) * Math.PI * 2
    return [
      new Vector3(Math.sin(th) * 0.92, 1 - 4.5 / 12, Math.cos(th) * 0.92),
      new Vector3(-Math.sin(th), 0, -Math.cos(th)),
    ]
  })
  for (const rev of [false, true]) {
    const cRes = await compileGeometryScript({
      code: `export function build({ THREE: T }) {
        const g = new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false)
        const pa = g.getAttribute('position'), ia = Array.from(g.index.array)
        const pt = (vi) => [pa.getX(vi), pa.getY(vi), pa.getZ(vi)]
        const lerp = (a, b, t) => [a[0]+(b[0]-a[0])*t, a[1]+(b[1]-a[1])*t, a[2]+(b[2]-a[2])*t]
        const tris = [], openCols = new Set([0, 16, 32, 48])
        for (let x = 0; x < 64; x++) for (let y = 0; y < 12; y++) {
          const o = (x * 12 + y) * 6
          if (openCols.has(x) && y === 4) continue
          if (openCols.has(x) && y === 3) {
            const tl = pt(ia[o]), bl = pt(ia[o+1]), tr = pt(ia[o+2]), br = pt(ia[o+4])
            tris.push([bl, tr, tl]); for (let s = 0; s < 640; s++) tris.push([lerp(bl, br, s/640), lerp(bl, br, (s+1)/640), tr])
          } else if (openCols.has(x) && y === 5) {
            const tl = pt(ia[o]), bl = pt(ia[o+1]), tr = pt(ia[o+2]), br = pt(ia[o+4])
            tris.push([bl, br, tr]); for (let s = 0; s < 640; s++) tris.push([bl, lerp(tl, tr, (s+1)/640), lerp(tl, tr, s/640)])
          } else { tris.push([pt(ia[o]), pt(ia[o+1]), pt(ia[o+2])], [pt(ia[o+3]), pt(ia[o+4]), pt(ia[o+5])]) }
        }
        for (let i = 64 * 12 * 6; i < ia.length; i += 3) tris.push([pt(ia[i]), pt(ia[i+1]), pt(ia[i+2])])
        if (${rev}) tris.reverse()
        const out = []; for (const [a, b, c] of tris) out.push(...a, ...b, ...c)
        const ng = new T.BufferGeometry(); ng.setAttribute('position', new T.Float32BufferAttribute(out, 3)); ng.computeVertexNormals()
        const m = new T.MeshStandardMaterial({ side: T.DoubleSide }); m.name = 'slot_shell'; return new T.Mesh(ng, m)
      }`,
      lodPolicy: 'auto',
    })
    expect(cRes.manifest.lods?.lod2.kind).toBe('reuse')
    for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(cRes, tier)
      expect(countBlocked(sc, cylHoles, 0.62)).toBe(0)
      expect(countBlocked(sc, cylSolids, 0.62)).toBe(4)
    }
  }
})

test('Astra #14 P1-4: flush partial backing keeps slanted tunnels open across thin/thick shapes while preserving solids', async () => {
  const obDir = new Vector3(0.24, 0, 1).normalize()
  const pRays = (centerZ: number, rayX = 0.497): [Vector3, Vector3][] =>
    Array.from({ length: 6 }, (_, r) => [
      new Vector3(rayX, 0.2 + r * 0.12, 0.02 - centerZ).addScaledVector(obDir, -0.2),
      obDir,
    ])
  const solidCtrlRays: [Vector3, Vector3][] = Array.from({ length: 6 }, (_, r) => [
    new Vector3(-0.2, 0.2 + r * 0.12, -0.002).addScaledVector(obDir, -0.2),
    obDir,
  ])

  for (const [merged, ds, plateW, plateX] of [
    [true, false, 1.5, -0.25],
    [true, true, 1.5, -0.25],
    [false, false, 1.5, -0.25],
    [false, true, 1.5, -0.25],
    [true, false, 1.504, -0.248],
  ] as const) {
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T, lib }) {
        const s = new T.Shape(); s.moveTo(-1, -0.5); s.lineTo(1, -0.5); s.lineTo(1, 0.5); s.lineTo(-1, 0.5); s.closePath()
        for (let r = 0; r < 6; r++) {
          const cy = -0.3 + r * 0.12, h = new T.Path()
          h.moveTo(0.491, cy - 0.006); h.lineTo(0.503, cy - 0.006); h.lineTo(0.503, cy + 0.006); h.lineTo(0.491, cy + 0.006); h.closePath(); s.holes.push(h)
        }
        const g = new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: 6 })
        const pos = g.getAttribute('position')
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i)
          if (Math.abs(x - 0.497) < 0.02 && Math.abs(y) < 0.4) pos.setX(i, x + 0.24 * (z - 0.02))
        }
        pos.needsUpdate = true
        const plate = new T.BoxGeometry(${plateW}, 1, 0.004).translate(${plateX}, 0, 0.042)
        const mat = new T.MeshStandardMaterial({ side: ${ds ? 'T.DoubleSide' : 'T.FrontSide'} }); mat.name = 'slot_metal'
        if (${merged}) return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([g, plate.toNonIndexed()]), mat)
        const grp = new T.Group(); grp.add(new T.Mesh(g, mat), new T.Mesh(plate, mat)); return grp
      }`,
      lodPolicy: 'auto',
    })
    expect(res.manifest.lods?.lod2.kind).toBe('reuse')
    const rayX = plateW === 1.504 ? 0.501 : 0.497
    for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(res, tier)
      expect(countBlocked(sc, pRays(0.022, rayX))).toBe(0)
      expect(countBlocked(sc, solidCtrlRays)).toBe(6)
    }
  }

  const thickRes = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const s = new T.Shape(); s.moveTo(-1, -0.5); s.lineTo(1, -0.5); s.lineTo(1, 0.5); s.lineTo(-1, 0.5); s.closePath()
      for (let r = 0; r < 6; r++) {
        const cy = -0.3 + r * 0.12, h = new T.Path()
        h.moveTo(0.491, cy - 0.006); h.lineTo(0.503, cy - 0.006); h.lineTo(0.503, cy + 0.006); h.lineTo(0.491, cy + 0.006); h.closePath(); s.holes.push(h)
      }
      const g = new T.ExtrudeGeometry(s, { depth: 0.4, bevelEnabled: false, steps: 6 })
      const pos = g.getAttribute('position')
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i)
        if (Math.abs(x - 0.497) < 0.02 && Math.abs(y) < 0.4) pos.setX(i, x + 0.24 * (z - 0.2))
      }
      pos.needsUpdate = true
      const m = new T.MeshStandardMaterial(); m.name = 'slot_metal'
      const grp = new T.Group(); grp.add(new T.Mesh(g, m), new T.Mesh(new T.BoxGeometry(1.5, 1, 0.02).translate(-0.25, 0, 0.41), m)); return grp
    }`,
    lodPolicy: 'auto',
  })
  expect(thickRes.manifest.lods?.lod2.kind).toBe('reuse')
  const thickRays: [Vector3, Vector3][] = Array.from({ length: 6 }, (_, r) => [
    new Vector3(0.497, 0.2 + r * 0.12, -0.01).addScaledVector(obDir, -0.4),
    obDir,
  ])
  for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
    expect(countBlocked(await tierScene(thickRes, tier), thickRays)).toBe(0)
  }

  const fullRes = await compileGeometryScript({
    code: `export function build({ THREE: T, lib }) {
      const s = new T.Shape(); s.moveTo(-1, -0.5); s.lineTo(1, -0.5); s.lineTo(1, 0.5); s.lineTo(-1, 0.5); s.closePath()
      for (let r = 0; r < 6; r++) {
        const cy = -0.3 + r * 0.12, h = new T.Path()
        h.moveTo(0.491, cy - 0.006); h.lineTo(0.503, cy - 0.006); h.lineTo(0.503, cy + 0.006); h.lineTo(0.491, cy + 0.006); h.closePath(); s.holes.push(h)
      }
      const g = new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: 6 })
      const plate = new T.BoxGeometry(2.04, 1, 0.004).translate(0, 0, 0.042)
      const mat = new T.MeshStandardMaterial(); mat.name = 'slot_metal'
      return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([g, plate.toNonIndexed()]), mat)
    }`,
    lodPolicy: 'auto',
  })
  expect(fullRes.manifest.lods?.lod2.kind).toBe('mesh')

  for (const [merged, ds, overlap, nonPlanar] of [
    [true, false, false, false],
    [false, true, false, false],
    [true, false, true, false],
    [true, false, false, true],
  ] as const) {
    const wsRes = await compileGeometryScript({
      code: `export function build({ THREE: T, lib }) {
        const s = new T.Shape(); s.moveTo(-1, -0.5); s.lineTo(1, -0.5); s.lineTo(1, 0.5); s.lineTo(-1, 0.5); s.closePath()
        for (let r = 0; r < 6; r++) {
          const cy = -0.3 + r * 0.12, h = new T.Path()
          h.moveTo(0.491, cy - 0.006); h.lineTo(0.503, cy - 0.006); h.lineTo(0.503, cy + 0.006); h.lineTo(0.491, cy + 0.006); h.closePath(); s.holes.push(h)
        }
        const g = new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: 6 })
        const pos = g.getAttribute('position')
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i), z = pos.getZ(i)
          pos.setX(i, x + 0.24 * (z - 0.02))
          if (${nonPlanar}) pos.setZ(i, z + 0.003 * Math.sin(x * Math.PI))
        }
        pos.needsUpdate = true
        const plate = new T.BoxGeometry(1.5, 1, 0.004).translate(-0.25, 0, 0.042)
        const mat = new T.MeshStandardMaterial({ side: ${ds ? 'T.DoubleSide' : 'T.FrontSide'} }); mat.name = 'slot_metal'
        const parts = [g, plate.toNonIndexed()]
        if (${overlap}) parts.push(new T.BoxGeometry(1.0, 1, 0.004).translate(-0.5, 0, 0.046).toNonIndexed())
        if (${merged}) return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), mat)
        const grp = new T.Group(); grp.add(new T.Mesh(g, mat), new T.Mesh(plate, mat)); return grp
      }`,
      lodPolicy: 'auto',
    })
    expect(wsRes.manifest.lods?.lod2.kind).toBe('reuse')
    const rayZ = overlap ? 0.024 : nonPlanar ? 0.021 : 0.022
    for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(wsRes, tier)
      expect(countBlocked(sc, pRays(rayZ, 0.497))).toBe(0)
      expect(countBlocked(sc, solidCtrlRays)).toBe(6)
    }
  }

  const continuousCol = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.Group(), stone = new T.MeshStandardMaterial(); stone.name = 'slot_stone'
      const shaft = new T.Mesh(new T.CylinderGeometry(0.24, 0.3, 3.0, 48, 24), stone); shaft.position.y = 1.5; g.add(shaft)
      const torus = new T.Mesh(new T.TorusGeometry(0.3, 0.06, 20, 48), stone); torus.rotation.x = Math.PI / 2; torus.position.y = 0.28; g.add(torus)
      return g
    }`,
    lodPolicy: 'auto',
  })
  expect(continuousCol.manifest.lods?.lod2.kind).toBe('mesh')
})

test('Astra #16 P1-1..4 + P2-1: compensated 40m screens, near-uniform 9th, 10um drift, tapered plate & weld', async () => {
  const mkGridRays = (
    scale: number,
    ox: (i: number) => number,
    oy: (j: number) => number,
    z: number,
    dir: Vector3,
  ): [Vector3, Vector3][] =>
    Array.from({ length: 135 }, (_, q): [Vector3, Vector3] => [
      new Vector3(ox(Math.floor(q / 9)) * scale, oy(q % 9) * scale, z),
      dir,
    ])
  const d1 = new Vector3(-0.4, 0, -1).normalize(),
    r1 = mkGridRays(
      1,
      (i) => 0.19 + i * 0.065,
      (j) => 0.14 + j * 0.09,
      0,
      d1,
    ).map(([o]): [Vector3, Vector3] => [o.clone().addScaledVector(d1, -0.2), d1])
  for (const s of [1e-4, 9.9999e-5, 249, 250]) {
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T, lib }) {
        const sh = new T.Shape(); sh.moveTo(-20, 0); sh.lineTo(20, 0); sh.lineTo(20, 1); sh.lineTo(-20, 1); sh.closePath()
        for (let i = 0; i < 15; i++) for (let j = 0; j < 9; j++) { const cx = 0.19 + i * 0.065, cy = 0.14 + j * 0.09, h = new T.Path(); h.moveTo(cx - 0.00125, cy - 0.00125); h.lineTo(cx + 0.00125, cy - 0.00125); h.lineTo(cx + 0.00125, cy + 0.00125); h.lineTo(cx - 0.00125, cy + 0.00125); h.closePath(); sh.holes.push(h) }
        const g = new T.ShapeGeometry(sh); g.scale(${s}, ${s}, ${s}); const h = g.clone().translate(0.02 * ${s}, 0, 0.05 * ${s})
        const m = new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([g, h]), new T.MeshStandardMaterial({ side: T.DoubleSide })); m.scale.setScalar(${1 / s}); return m }`,
      lodPolicy: 'auto',
    })
    for (const t of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(res, t)
      expect(countBlocked(sc, r1)).toBe(0)
      expect(countBlocked(sc, [[new Vector3(-1, 0.5, 0).addScaledVector(d1, -0.2), d1]])).toBe(1)
    }
  }
  const a = 0.083333,
    b = 0.0833336
  for (const [last, flip] of [
    [true, false],
    [false, false],
    [true, true],
  ] as const) {
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T }) {
        const sh = new T.Shape(); sh.moveTo(-1.2, 0); sh.lineTo(1.2, 0); sh.lineTo(1.2, 1); sh.lineTo(-1.2, 1); sh.closePath()
        for (let i = 0; i < 15; i++) for (let j = 0; j < 9; j++) { const cx = 0.19 + i * 0.065, cy = 0.14 + j * 0.09, h = new T.Path(); h.moveTo(cx - 0.006, cy - 0.006); h.lineTo(cx + 0.006, cy - 0.006); h.lineTo(cx + 0.006, cy + 0.006); h.lineTo(cx - 0.006, cy + 0.006); h.closePath(); sh.holes.push(h) }
        const im = new T.InstancedMesh(new T.ShapeGeometry(sh), new T.MeshStandardMaterial({ side: T.DoubleSide }), 9), m = new T.Matrix4(), k = ${last} ? 0 : 1
        if (${!last}) im.setMatrixAt(0, m.makeScale(${b}, ${b}, ${a}).setPosition(0, 0, 0).clone())
        for (let q = 0; q < 8; q++) im.setMatrixAt(q + k, m.makeScale(${a}, ${a}, ${b}).setPosition((q % 2 ? 1 : -1) * 2, Math.floor(q / 2) * 0.2, 0).clone())
        if (${last}) im.setMatrixAt(8, m.makeScale(${b}, ${b}, ${a}).setPosition(0, 0, 0).clone()); if (${flip}) im.scale.x = -1; return im }`,
      lodPolicy: 'auto',
    })
    const fx = flip ? -1 : 1,
      zDir = new Vector3(0, 0, -1),
      rays = mkGridRays(
        b,
        (i) => (0.19 + i * 0.065) * fx,
        (j) => 0.14 + j * 0.09,
        0.5,
        zDir,
      )
    for (const t of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(res, t)
      expect(countBlocked(sc, rays)).toBe(0)
      expect(countBlocked(sc, [[new Vector3(-1 * b * fx, 0.5 * b, 0.5), zDir]])).toBe(1)
    }
  }
  const dd = new Vector3(1.3, 0, 1).normalize(),
    dRays: [Vector3, Vector3][] = Array.from({ length: 126 }, (_, q) => [
      new Vector3(-0.8 + (q % 21) * 0.08, 0.2 + Math.floor(q / 21) * 0.12, 0).addScaledVector(
        dd,
        -0.2,
      ),
      dd,
    ])
  for (const mode of ['mesh', 'splitGroup'] as const) {
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T }) {
        const sh = new T.Shape(); sh.moveTo(-1, -0.5); sh.lineTo(1, -0.5); sh.lineTo(1, 0.5); sh.lineTo(-1, 0.5); sh.closePath()
        for (let r = 0; r < 6; r++) for (let c = 0; c < 21; c++) { const x = -0.8 + c * 0.08, y = -0.3 + r * 0.12, h = new T.Path(); h.moveTo(x - 0.002, y - 0.002); h.lineTo(x + 0.002, y - 0.002); h.lineTo(x + 0.002, y + 0.002); h.lineTo(x - 0.002, y + 0.002); h.closePath(); sh.holes.push(h) }
        const g = new T.ExtrudeGeometry(sh, { depth: 0.04, bevelEnabled: false, steps: 2 }), p = g.getAttribute('position')
        for (let i = 0; i < p.count; i++) p.setX(i, p.getX(i) + 1.3 * (p.getZ(i) - 0.02)); for (let i = g.groups[1].start; i < p.count; i++) p.setZ(i, p.getZ(i) + 1e-5); p.needsUpdate = true
        const m0 = new T.MeshStandardMaterial(), m1 = new T.MeshStandardMaterial()
        if (${mode === 'mesh'}) return new T.Mesh(g, [m0, m1])
        const c = g.clone(); c.clearGroups(); c.setDrawRange(g.groups[0].start, g.groups[0].count); const w = g.clone(); w.clearGroups(); w.setDrawRange(g.groups[1].start, g.groups[1].count)
        const grp = new T.Group(); grp.add(new T.Mesh(c, m0), new T.Mesh(w, m1)); return grp }`,
      lodPolicy: 'auto',
    })
    for (const t of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(res, t)
      expect(countBlocked(sc, dRays)).toBe(0)
      expect(countBlocked(sc, [[new Vector3(0.9, 0.5, 0).addScaledVector(dd, -0.2), dd]])).toBe(1)
    }
  }
  const td = new Vector3(0.3, 0, 1).normalize(),
    tRays: [Vector3, Vector3][] = Array.from({ length: 6 }, (_, r) => [
      new Vector3(0.497, 0.2 + r * 0.12, -0.002).addScaledVector(td, -0.2),
      td,
    ])
  for (const [merged, ds] of [
    [true, false],
    [false, true],
  ] as const) {
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T, lib }) {
        const sh = new T.Shape(); sh.moveTo(-1, -0.5); sh.lineTo(1, -0.5); sh.lineTo(1, 0.5); sh.lineTo(-1, 0.5); sh.closePath()
        for (let r = 0; r < 6; r++) { const cy = -0.3 + r * 0.12, h = new T.Path(); h.moveTo(0.491, cy - 0.006); h.lineTo(0.503, cy - 0.006); h.lineTo(0.503, cy + 0.006); h.lineTo(0.491, cy + 0.006); h.closePath(); sh.holes.push(h) }
        const g = new T.ExtrudeGeometry(sh, { depth: 0.04, bevelEnabled: false, steps: 6 }), p = g.getAttribute('position')
        for (let i = 0; i < p.count; i++) p.setZ(i, 0.02 + (p.getZ(i) - 0.02) * (1.1 - 0.9 * p.getX(i))); p.needsUpdate = true
        const plate = new T.BoxGeometry(1.505, 1, 0.004).translate(-0.2475, 0, 0.062), mat = new T.MeshStandardMaterial({ side: ${ds ? 'T.DoubleSide' : 'T.FrontSide'} })
        if (${merged}) return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([g, plate.toNonIndexed()]), mat)
        const grp = new T.Group(); grp.add(new T.Mesh(g, mat), new T.Mesh(plate, mat)); return grp }`,
      lodPolicy: 'auto',
    })
    expect(res.manifest.lods?.lod2.kind).toBe('reuse')
    for (const t of ['lod0', 'lod1', 'lod2'] as const) {
      const sc = await tierScene(res, t)
      expect(countBlocked(sc, tRays)).toBe(0)
      expect(countBlocked(sc, [[new Vector3(0.2, 0.5, 0.02).addScaledVector(td, -0.2), td]])).toBe(
        1,
      )
    }
  }
  expect(
    weldBoundaryVertices(
      [0, 2, 3, 1, 4, 5],
      [0, 0, 0, 1e-6, 0, 0, 2e-6, 0, 0, 0, 0.5, 0, 0, -0.5, 0, 0, 0, 0.25],
      [0, 1, 2, 3, 4, 5],
      1,
      1e6,
    ),
  ).toEqual([0, 2, 3, 0, 4, 5])
})
