import { expect, test } from 'bun:test'
import { Raycaster, Vector3 } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { compileGeometryScript } from './compile'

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

test('Astra #14 P1-1: compensated 1e-10/1e10 cylinder preserves all 64 openings while solid neighbor blocks 64/64', async () => {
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
  for (const s of [1e-10, 1e-20]) {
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

test('Astra #14 P1-2: rounded Gram keys never collapse threshold-straddling instance representatives', async () => {
  const cases = [
    [0.08333 / 512, 1.000001, 0.083335 / 512, 1, true],
    [0.08333 / 512, 1.000001, 0.083335 / 512, 1, false],
    [0.08333333333333 / 512, 1.000000000001, 0.08333333333334 / 512, 1, true],
  ] as const
  for (const [smallXY, smallZ, bigXY, bigZ, ninthLast] of cases) {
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
})

test('Astra #14 P1-3: stitched non-uniform scale & Float32 drift preserve oblique genus across bin boundaries', async () => {
  for (const [shear, wzScale, wzTrans, meshZScale, meshZPos, pts8] of [
    [0.55192, 1 / 5, 0, 5, 0, false],
    [0.75, 1 / 5000, 0.1, 5000, -500, true],
  ] as const) {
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
