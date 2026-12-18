import { expect, test } from 'bun:test'
import { type Group, Raycaster, Vector3 } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { compileGeometryScript, runAutoLodPass } from './index'

const loader = new GLTFLoader()

async function decodeTier(glb: ArrayBuffer) {
  const { scene } = await loader.parseAsync(glb, '')
  scene.updateMatrixWorld(true)
  return scene
}

function blockedCount(scene: Group, rays: Raycaster[]) {
  return rays.filter((r) => r.intersectObject(scene, true).length > 0).length
}

function radialRay(idx: number, segs: number, y: number, far = Infinity) {
  const a = ((idx + 0.5) / segs) * Math.PI * 2
  const x = Math.sin(a)
  const z = Math.cos(a)
  return new Raycaster(new Vector3(x * 0.9, y, z * 0.9), new Vector3(-x, 0, -z), 0, far)
}

function makePeepCode(dx = 0, bx = 0, reverseCaps = false) {
  const loopOrder = reverseCaps ? 'for (let i = 1; i >= 0; i--)' : 'for (let i = 0; i < 2; i++)'
  return `export function build({ THREE: T, lib }) {
    const n = 64, parts = []
    parts.push(new T.CylinderGeometry(0.5, 0.5, 1, n, 8, true).rotateX(Math.PI / 2).toNonIndexed())
    ${loopOrder} {
      const s = new T.Shape(), p = new T.Path()
      for (let j = 0; j < n; j++) {
        const a = (2 * Math.PI * j) / n, x = 0.5 * Math.sin(a), y = 0.5 * Math.cos(a)
        if (!j) s.moveTo(x, y)
        else s.lineTo(x, y)
      }
      s.closePath()
      for (let j = 0; j < 16; j++) {
        const a = (2 * Math.PI * j) / 16, x = 0.014 * Math.sin(a) + (i ? -${bx} : ${dx}), y = 0.014 * Math.cos(a)
        if (!j) p.moveTo(x, y)
        else p.lineTo(x, y)
      }
      p.closePath()
      s.holes.push(p)
      parts.push(new T.ShapeGeometry(s).translate(0, 0, 0.5).rotateY(i * Math.PI).toNonIndexed())
    }
    const m = new T.MeshStandardMaterial({ side: T.DoubleSide }); m.name = 'slot_shell'
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), m)
  }`
}

function makeSlatsBossCode(gap: number, diskSegments: number) {
  return `export function build({ THREE: T, lib }) {
    const parts = []
    for (const f of [-1, 1]) {
      parts.push(new T.BoxGeometry(0.9, 1, 0.02).translate(f * 0.55, 0.5, 0).toNonIndexed())
      parts.push(new T.BoxGeometry(0.4, 0.4, 0.02).translate(0, 0.5 + f * 0.3, 0).toNonIndexed())
    }
    for (let i = 0; i < 4; i++) {
      parts.push(
        new T.BoxGeometry(0.24, 0.4 + i * 0.017, 0.02, 1, 1, 1)
          .translate(0.12 + ${gap / 2}, 0, 0)
          .rotateZ(Math.PI / 4 + (i * Math.PI) / 2)
          .translate(0.017, 0.517, 0)
          .toNonIndexed(),
      )
    }
    if (${diskSegments} > 0) {
      parts.push(
        new T.CylinderGeometry(0.07, 0.07, 0.02, ${diskSegments}, 1)
          .rotateX(Math.PI / 2)
          .translate(-0.48, 0.21, 0)
          .toNonIndexed(),
      )
    }
    const m = new T.MeshStandardMaterial({ side: T.FrontSide }); m.name = 'slot_wall'
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), m)
  }`
}

function makeTabsGridCode(tabSize: number, extraCount: number) {
  return `export function build({ THREE: T, lib }) {
    const n = 96, rows = 24
    const g = new T.CylinderGeometry(0.6, 0.6, 1, n, rows, false).translate(0, 0.5, 0)
    const idx = Array.from(g.index.array), kept = [], tabs = []
    for (let x = 0; x < n; x++) for (let y = 0; y < rows; y++) {
      if (x % 48 === 0 && y === 10) {
        const th = ((x + 0.5) / n) * Math.PI * 2, yc = 1 - (y + 0.5) / rows
        tabs.push(
          new T.BoxGeometry(${tabSize}, ${tabSize}, 0.002)
            .rotateY(th)
            .translate(Math.sin(th) * 0.5993, yc, Math.cos(th) * 0.5993)
            .toNonIndexed(),
        )
        continue
      }
      const offset = (x * rows + y) * 6
      for (let k = 0; k < 6; k++) kept.push(idx[offset + k])
    }
    for (let i = n * rows * 6; i < idx.length; i++) kept.push(idx[i])
    for (let i = 0; i < ${extraCount}; i++) {
      tabs.push(
        new T.BoxGeometry(0.006, 0.006, 0.003)
          .translate((i % 24 - 11.5) * 0.021, 0.09 + Math.floor(i / 24) * 0.014, 0.1)
          .toNonIndexed(),
      )
    }
    g.clearGroups(); g.setIndex(kept)
    const m = new T.MeshStandardMaterial({ side: T.DoubleSide }); m.name = 'slot_shell'
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([g.toNonIndexed(), ...tabs]), m)
  }`
}

function makeBatchedGridCode(
  batches: number,
  variant: 'open' | 'mixed',
  variation: number,
  segments = 64,
  rows = 8,
  scaleStep = 0.0002,
) {
  const count = 2048 / batches
  return `export function build({ THREE: T }) {
    const group = new T.Group(), m = new T.MeshStandardMaterial({ side: T.FrontSide }); m.name = 'slot_post'
    for (let b = 0; b < ${batches}; b++) {
      const g = new T.CylinderGeometry(0.1, 0.1, 1, ${segments}, ${rows}, ${variant === 'open' ? 'true' : 'b % 2 === 0'})
      const im = new T.InstancedMesh(g, m, ${count}), mat = new T.Matrix4()
      for (let i = 0; i < ${count}; i++) {
        const j = i % ${variation}
        mat.makeRotationY(j * 0.013).scale(new T.Vector3(1 + ${scaleStep} * j, 1, 1))
          .setPosition((i % 64) * 0.35, 0.5, Math.floor((i + b * ${count}) / 64) * 0.35)
        im.setMatrixAt(i, mat)
      }
      group.add(im)
    }
    return group
  }`
}

test('Astra #19 P1-1: cap-order-invariant lathe pole check rejects front/back-first peepholes while keeping real lathes', async () => {
  for (const [dx, bx, reverse] of [
    [0, 0.006, false],
    [0, 0.006, true],
    [0, 0, false],
  ] as const) {
    const res = await compileGeometryScript({
      code: makePeepCode(dx, bx, reverse),
      lodPolicy: 'auto',
    })
    const { lod1, lod2 } = res.manifest.lods!
    expect(lod2).toEqual({ kind: 'reuse', level: 1 })
    const glb1 = lod1.kind === 'mesh' ? res.sidecars![lod1.artifact]! : res.glb
    const openRay = [new Raycaster(new Vector3((dx + bx) / 2, 0.5, 1), new Vector3(0, 0, -1))]
    const solidRay = [new Raycaster(new Vector3(-0.13, 0.5, 1), new Vector3(0, 0, -1))]
    for (const scene of [await decodeTier(res.glb), await decodeTier(glb1)]) {
      expect(blockedCount(scene, openRay)).toBe(0)
      expect(blockedCount(scene, solidRay)).toBe(1)
    }
  }

  const pedestalResCode = `export function build({ THREE: T }) {
    const profile = [
      new T.Vector2(0.01, 0), new T.Vector2(0.22, 0), new T.Vector2(0.18, 0.12),
      new T.Vector2(0.08, 0.35), new T.Vector2(0.08, 0.68), new T.Vector2(0.24, 0.72),
      new T.Vector2(0.01, 0.72),
    ]
    const m = new T.MeshStandardMaterial(); m.name = 'slot_stone'
    return new T.Mesh(new T.LatheGeometry(profile, 48), m)
  }`
  const pedRes = await compileGeometryScript({ code: pedestalResCode, lodPolicy: 'auto' })
  expect(pedRes.manifest.lods?.lod2.kind).toBe('mesh')

  const pedTableCode = `export function build({ THREE: T, lib }) {
    const parts = [
      new T.LatheGeometry([
        new T.Vector2(0.01, 0), new T.Vector2(0.35, 0), new T.Vector2(0.32, 0.06),
        new T.Vector2(0.11, 0.14), new T.Vector2(0.09, 0.68), new T.Vector2(0.38, 0.72),
        new T.Vector2(0.38, 0.76), new T.Vector2(0.01, 0.76),
      ], 64).toNonIndexed(),
    ]
    for (let i = 0; i < 20; i++) {
      const a = (i / 20) * Math.PI * 2
      parts.push(new T.CylinderGeometry(0.012, 0.012, 0.52, 8).translate(Math.cos(a) * 0.095, 0.41, Math.sin(a) * 0.095).toNonIndexed())
    }
    const m = new T.MeshStandardMaterial(); m.name = 'slot_stone'
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), m)
  }`
  const pedTable = await compileGeometryScript({ code: pedTableCode, lodPolicy: 'auto' })
  expect(pedTable.manifest.lods?.lod2.kind).toBe('mesh')
  const staticPass = await runAutoLodPass(await decodeTier(pedTable.glb), pedTable.glb, {
    lodPolicy: 'auto',
  })
  expect(staticPass?.lods?.lod2.kind).toBe('mesh')
})

test('Astra #19 P1-2: sweep-line intersection & fail-closed faceStats catch rotated gaps beside 480-4500 seg bosses', async () => {
  const openRay = [new Raycaster(new Vector3(0.017, 0.517, 1), new Vector3(0, 0, -1))]
  const solidRay = [new Raycaster(new Vector3(0, 0.5, 1), new Vector3(0, 0, -1))]
  for (const [gap, segs] of [
    [0.004, 480],
    [0.004, 520],
    [0.002, 520],
    [0.002, 1500],
    [0.004, 4500],
  ] as const) {
    const res = await compileGeometryScript({
      code: makeSlatsBossCode(gap, segs),
      lodPolicy: 'auto',
    })
    const { lod1, lod2 } = res.manifest.lods!
    expect(lod2).toEqual({ kind: 'reuse', level: 1 })
    const glb1 = lod1.kind === 'mesh' ? res.sidecars![lod1.artifact]! : res.glb
    for (const scene of [await decodeTier(res.glb), await decodeTier(glb1)]) {
      expect(blockedCount(scene, openRay)).toBe(0)
      expect(blockedCount(scene, solidRay)).toBe(1)
    }
  }

  const sphereRes = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const m = new T.MeshStandardMaterial(); m.name = 'slot_shell'
      return new T.Mesh(new T.SphereGeometry(1, 96, 64), m)
    }`,
    lodPolicy: 'auto',
  })
  expect(sphereRes.manifest.lods?.lod1.kind).toBe('mesh')
  expect(sphereRes.manifest.lods?.lod2.kind).toBe('mesh')
})

test.each([509, 510, 800])(
  'the 4 mm tabs survive among %i extra components',
  async (extraCount) => {
    const openRays = [radialRay(0, 96, 0.549), radialRay(0, 96, 0.576)]
    const tabRays = [radialRay(0, 96, 0.5625, 0.4), radialRay(48, 96, 0.5625, 0.4)]
    const res = await compileGeometryScript({
      code: makeTabsGridCode(0.004, extraCount),
      lodPolicy: 'auto',
    })
    const { lod1, lod2 } = res.manifest.lods!
    expect(lod2).toEqual({ kind: 'reuse', level: 1 })
    const glb1 = lod1.kind === 'mesh' ? res.sidecars![lod1.artifact]! : res.glb
    for (const scene of [await decodeTier(res.glb), await decodeTier(glb1)]) {
      expect(blockedCount(scene, openRays)).toBe(0)
      expect(blockedCount(scene, tabRays)).toBe(2)
    }
  },
)

test.each([
  [32, 'open', 32, 64, 8, 0.0002],
  [32, 'open', 33, 64, 8, 0.0002],
  [4, 'mixed', 32, 64, 8, 0.0002],
  [4, 'open', 32, 96, 8, 0.0002],
  [32, 'open', 32, 64, 8, 0.02],
] as const)(
  '%i batches of %s cylinders with %i transforms, %i segments, %i rows and scale step %f compile in under 3 s',
  async (batches, variant, variation, segs, rows, scaleStep) => {
    const t0 = performance.now()
    const res = await compileGeometryScript({
      code: makeBatchedGridCode(batches, variant, variation, segs, rows, scaleStep),
      lodPolicy: 'auto',
    })
    expect(performance.now() - t0).toBeLessThan(3000)
    expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  },
)

test('batched rings retain both material slots and 1,100 triangles at LOD1', async () => {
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
  const ringsRes = await compileGeometryScript({ code: rings })
  expect(ringsRes.manifest.lods?.lod1.kind).toBe('mesh')
  if (ringsRes.manifest.lods?.lod1.kind === 'mesh') {
    expect(ringsRes.manifest.lods.lod1.cost?.storedTriangles).toBe(1100)
    expect([...ringsRes.manifest.lods.lod1.slotIds].sort()).toEqual(['front', 'sides'])
  }
  expect(ringsRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
})
