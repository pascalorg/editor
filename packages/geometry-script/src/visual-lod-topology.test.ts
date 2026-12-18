import { expect, test } from 'bun:test'
import { type Object3D, Raycaster, Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { compileGeometryScript } from './compile'

async function tierScene(
  result: Awaited<ReturnType<typeof compileGeometryScript>>,
  tier: 'lod1' | 'lod2',
): Promise<Object3D> {
  const spec = result.manifest.lods![tier]
  if (spec.kind === 'mesh') {
    return (await new GLTFLoader().parseAsync(result.sidecars![spec.artifact]!, '')).scene
  }
  if (spec.kind === 'reuse' && spec.level === 1 && tier === 'lod2') {
    return tierScene(result, 'lod1')
  }
  return (await new GLTFLoader().parseAsync(result.glb, '')).scene
}

function countBlocked(scene: Object3D, rays: readonly [Vector3, Vector3][]): number {
  let blocked = 0
  for (const [origin, dir] of rays) {
    if (new Raycaster(origin, dir).intersectObject(scene, true).length > 0) blocked++
  }
  return blocked
}

test('LOD1 and LOD2 preserve 135/135 and 270/270 small 12mm holes beside a large 400mm cutout', async () => {
  const panelCode = (instances: number) => `export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
    const big = new T.Path()
    big.moveTo(-0.76, 0.3); big.lineTo(-0.36, 0.3); big.lineTo(-0.36, 0.7); big.lineTo(-0.76, 0.7); big.closePath()
    s.holes.push(big)
    for (let i = 0; i < 15; i++) for (let j = 0; j < 9; j++) {
      const cx = 0.19 + i * 0.065, cy = 0.14 + j * 0.09, r = 0.006
      const h = new T.Path()
      h.moveTo(cx - r, cy - r); h.lineTo(cx + r, cy - r); h.lineTo(cx + r, cy + r); h.lineTo(cx - r, cy + r); h.closePath()
      s.holes.push(h)
    }
    const g = new T.ExtrudeGeometry(s, { depth: 0.06, bevelEnabled: false, steps: 2 })
    const m = new T.MeshStandardMaterial()
    if (${instances} === 1) return new T.Mesh(g, m)
    const grp = new T.Group()
    for (let k = 0; k < ${instances}; k++) {
      const mesh = new T.Mesh(g, m)
      mesh.position.z = k * 0.5
      grp.add(mesh)
    }
    return grp
  }`

  for (const instances of [1, 2]) {
    const res = await compileGeometryScript({ code: panelCode(instances), lodPolicy: 'auto' })
    expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
    const rays: [Vector3, Vector3][] = []
    for (let k = 0; k < instances; k++) {
      const originZ = instances === 1 ? 1 : 0
      const dirZ = instances === 1 ? -1 : k === 0 ? -1 : 1
      for (let i = 0; i < 15; i++) {
        for (let j = 0; j < 9; j++) {
          rays.push([
            new Vector3(0.19 + i * 0.065, 0.14 + j * 0.09, originZ),
            new Vector3(0, 0, dirZ),
          ])
        }
      }
    }
    const s1 = await tierScene(res, 'lod1')
    const s2 = await tierScene(res, 'lod2')
    expect(countBlocked(s1, rays)).toBe(0)
    expect(countBlocked(s2, rays)).toBe(0)
  }
})

test('3x3m panel with 1152-subdivided borders and 21x21 5mm holes resists phase aliasing at LOD2', async () => {
  for (const shift of [0, 0.002]) {
    const code = `export function build({ THREE: T, lib }) {
      const s = new T.Shape()
      s.moveTo(-1.375, -1.375); s.lineTo(1.375, -1.375); s.lineTo(1.375, 1.375); s.lineTo(-1.375, 1.375); s.closePath()
      for (let i = 0; i < 21; i++) for (let j = 0; j < 21; j++) {
        const cx = -1.25 + ${shift} + i * 0.125, cy = -1.25 + j * 0.125, r = 0.0025
        const h = new T.Path()
        h.moveTo(cx - r, cy - r); h.lineTo(cx + r, cy - r); h.lineTo(cx + r, cy + r); h.lineTo(cx - r, cy + r); h.closePath()
        s.holes.push(h)
      }
      const center = new T.ShapeGeometry(s)
      const top = new T.PlaneGeometry(3, 0.125, 1152, 1).translate(0, 1.4375, 0)
      const bot = new T.PlaneGeometry(3, 0.125, 1152, 1).translate(0, -1.4375, 0)
      const left = new T.PlaneGeometry(0.125, 2.75, 1, 1056).translate(-1.4375, 0, 0)
      const right = new T.PlaneGeometry(0.125, 2.75, 1, 1056).translate(1.4375, 0, 0)
      const merged = lib.BufferGeometryUtils.mergeGeometries([center, top, bot, left, right].map(g => g.index ? g.toNonIndexed() : g))
      return new T.Mesh(merged, new T.MeshStandardMaterial({ side: T.DoubleSide }))
    }`
    const res = await compileGeometryScript({ code, lodPolicy: 'auto' })
    expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
    const rays: [Vector3, Vector3][] = []
    for (let i = 0; i < 21; i++) {
      for (let j = 0; j < 21; j++) {
        rays.push([
          new Vector3(-1.25 + shift + i * 0.125, -1.25 + j * 0.125 + 1.5, 1),
          new Vector3(0, 0, -1),
        ])
      }
    }
    const s1 = await tierScene(res, 'lod1')
    const s2 = await tierScene(res, 'lod2')
    expect(countBlocked(s1, rays)).toBe(0)
    expect(countBlocked(s2, rays)).toBe(0)
  }
})

test('curved perforated cylinder (capped) and open 180-deg arch preserve all radial holes through LOD2', async () => {
  const cylCode = `export function build({ THREE: T }) {
    const g = new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false)
    const idx = Array.from(g.index.array), kept = [], torsoEnd = 64 * 12 * 6
    for (let x = 0; x < 64; x++) for (let y = 0; y < 12; y++) {
      const off = (x * 12 + y) * 6
      if (x % 4 === 0 && y % 3 === 1) continue
      for (let k = 0; k < 6; k++) kept.push(idx[off + k])
    }
    for (let i = torsoEnd; i < idx.length; i++) kept.push(idx[i])
    g.clearGroups(); g.setIndex(kept)
    return new T.Mesh(g, new T.MeshStandardMaterial({ side: T.DoubleSide }))
  }`
  const cylRes = await compileGeometryScript({ code: cylCode, lodPolicy: 'auto' })
  expect(cylRes.manifest.lods?.lod1.kind).toBe('mesh')
  expect(cylRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  const cylRays: [Vector3, Vector3][] = []
  for (let x = 0; x < 64; x++) {
    for (let y = 0; y < 12; y++) {
      if (!(x % 4 === 0 && y % 3 === 1)) continue
      const th = ((x + 0.5) / 64) * Math.PI * 2
      cylRays.push([
        new Vector3(Math.sin(th) * 0.2, 1 - (y + 0.5) / 12, Math.cos(th) * 0.2),
        new Vector3(Math.sin(th), 0, Math.cos(th)),
      ])
    }
  }
  expect(countBlocked(await tierScene(cylRes, 'lod1'), cylRays)).toBe(0)
  expect(countBlocked(await tierScene(cylRes, 'lod2'), cylRays)).toBe(0)

  const archCode = `export function build({ THREE: T }) {
    const g = new T.CylinderGeometry(0.6, 0.6, 1, 96, 12, true, 0, Math.PI)
    const idx = Array.from(g.index.array), kept = []
    for (let x = 0; x < 96; x++) for (let y = 0; y < 12; y++) {
      const off = (x * 12 + y) * 6
      if (x % 4 === 0 && y % 3 === 1) continue
      for (let k = 0; k < 6; k++) kept.push(idx[off + k])
    }
    g.clearGroups(); g.setIndex(kept)
    return new T.Mesh(g, new T.MeshStandardMaterial({ side: T.DoubleSide }))
  }`
  const archRes = await compileGeometryScript({ code: archCode, lodPolicy: 'auto' })
  expect(archRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  const archRays: [Vector3, Vector3][] = []
  for (let x = 0; x < 96; x++) {
    for (let y = 0; y < 12; y++) {
      if (!(x % 4 === 0 && y % 3 === 1)) continue
      const th = ((x + 0.5) / 96) * Math.PI
      archRays.push([
        new Vector3(-0.3, 1 - (y + 0.5) / 12, 0),
        new Vector3(Math.sin(th), 0, Math.cos(th)),
      ])
    }
  }
  expect(countBlocked(await tierScene(archRes, 'lod1'), archRays)).toBe(0)
  expect(countBlocked(await tierScene(archRes, 'lod2'), archRays)).toBe(0)

  const thickCylCode = `export function build({ THREE: T }) {
    const segX = 64, segY = 12, rOut = 0.6, rIn = 0.54, H = 1.0
    const pos = [], idx = []
    const addQuad = (a, b, c, d) => {
      const base = pos.length / 3
      pos.push(...a, ...b, ...c, ...d)
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
    }
    const pt = (r, x, y) => {
      const th = (x / segX) * Math.PI * 2
      return [Math.sin(th) * r, (y / segY) * H, Math.cos(th) * r]
    }
    for (let x = 0; x < segX; x++) {
      addQuad(pt(rIn, x, 0), pt(rOut, x, 0), pt(rOut, x + 1, 0), pt(rIn, x + 1, 0))
      addQuad(pt(rOut, x, segY), pt(rIn, x, segY), pt(rIn, x + 1, segY), pt(rOut, x + 1, segY))
      for (let y = 0; y < segY; y++) {
        const o00 = pt(rOut, x, y), o10 = pt(rOut, x + 1, y), o11 = pt(rOut, x + 1, y + 1), o01 = pt(rOut, x, y + 1)
        const i00 = pt(rIn, x, y), i10 = pt(rIn, x + 1, y), i11 = pt(rIn, x + 1, y + 1), i01 = pt(rIn, x, y + 1)
        if (x % 4 === 0 && (y === 3 || y === 8)) {
          addQuad(o00, o10, i10, i00); addQuad(o10, o11, i11, i10)
          addQuad(o11, o01, i01, i11); addQuad(o01, o00, i00, i01)
        } else {
          addQuad(o00, o10, o11, o01); addQuad(i10, i00, i01, i11)
        }
      }
    }
    const g = new T.BufferGeometry()
    g.setAttribute('position', new T.Float32BufferAttribute(pos, 3))
    g.setIndex(idx)
    g.computeVertexNormals()
    return new T.Mesh(g, new T.MeshStandardMaterial())
  }`
  const thickRes = await compileGeometryScript({ code: thickCylCode, lodPolicy: 'auto' })
  expect(thickRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  const thickRays: [Vector3, Vector3][] = []
  for (let x = 0; x < 64; x++) {
    for (const y of [3, 8]) {
      if (x % 4 !== 0) continue
      const th = ((x + 0.5) / 64) * Math.PI * 2
      thickRays.push([
        new Vector3(Math.sin(th) * 0.2, (y + 0.5) / 12, Math.cos(th) * 0.2),
        new Vector3(Math.sin(th), 0, Math.cos(th)),
      ])
    }
  }
  expect(countBlocked(await tierScene(thickRes, 'lod1'), thickRays)).toBe(0)
  expect(countBlocked(await tierScene(thickRes, 'lod2'), thickRays)).toBe(0)
})

test('micro-hole 4mm and staggered 2.5mm perforated panels stay open through LOD2', async () => {
  const grid4Code = `export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
    for (let i = 0; i < 21; i++) for (let j = 0; j < 6; j++) {
      const cx = -1.0 + i * 0.1, cy = 0.15 + j * 0.14, r = 0.002
      const h = new T.Path()
      h.moveTo(cx - r, cy - r); h.lineTo(cx + r, cy - r); h.lineTo(cx + r, cy + r); h.lineTo(cx - r, cy + r); h.closePath()
      s.holes.push(h)
    }
    return new T.Mesh(new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: 2 }), new T.MeshStandardMaterial())
  }`
  const r4 = await compileGeometryScript({ code: grid4Code, lodPolicy: 'auto' })
  expect(r4.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  const rays4: [Vector3, Vector3][] = []
  for (let i = 0; i < 21; i++) {
    for (let j = 0; j < 6; j++) {
      rays4.push([new Vector3(-1.0 + i * 0.1, 0.15 + j * 0.14, 1), new Vector3(0, 0, -1)])
    }
  }
  expect(countBlocked(await tierScene(r4, 'lod1'), rays4)).toBe(0)
  expect(countBlocked(await tierScene(r4, 'lod2'), rays4)).toBe(0)

  const stagCode = `export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
    for (let j = 0; j < 10; j++) for (let i = 0; i < 22; i++) {
      const cx = -1.05 + (i + (j % 2 ? 0.5 : 0)) * 0.095, cy = 0.1 + j * 0.09, r = 0.00125
      const h = new T.Path()
      h.moveTo(cx - r, cy - r); h.lineTo(cx + r, cy - r); h.lineTo(cx + r, cy + r); h.lineTo(cx - r, cy + r); h.closePath()
      s.holes.push(h)
    }
    return new T.Mesh(new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false, steps: 2 }), new T.MeshStandardMaterial())
  }`
  const rStag = await compileGeometryScript({ code: stagCode, lodPolicy: 'auto' })
  expect(rStag.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  const raysStag: [Vector3, Vector3][] = []
  for (let j = 0; j < 10; j++) {
    for (let i = 0; i < 22; i++) {
      raysStag.push([
        new Vector3(-1.05 + (i + (j % 2 ? 0.5 : 0)) * 0.095, 0.1 + j * 0.09, 1),
        new Vector3(0, 0, -1),
      ])
    }
  }
  expect(countBlocked(await tierScene(rStag, 'lod1'), raysStag)).toBe(0)
  expect(countBlocked(await tierScene(rStag, 'lod2'), raysStag)).toBe(0)
})

test('standalone thick torus reuses LOD1 while solid controls keep LOD2 proxies', async () => {
  const torusRes = await compileGeometryScript({
    code: 'export function build({THREE:T}){return new T.Mesh(new T.TorusGeometry(0.6,0.15,24,48),new T.MeshStandardMaterial())}',
    lodPolicy: 'auto',
  })
  expect(torusRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })

  const columnRes = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.Group(), stone = new T.MeshStandardMaterial(); stone.name = 'slot_stone'
      const base = new T.Mesh(new T.CylinderGeometry(0.32,0.36,0.28,48,4), stone); base.position.y=0.14; g.add(base)
      const torus = new T.Mesh(new T.TorusGeometry(0.3,0.06,20,48), stone); torus.rotation.x=Math.PI/2; torus.position.y=0.28; g.add(torus)
      const shaft = new T.Mesh(new T.CylinderGeometry(0.22,0.26,2.5,48,18), stone); shaft.position.y=1.53; g.add(shaft)
      const cap = new T.Mesh(new T.CylinderGeometry(0.36,0.23,0.28,48,6), stone); cap.position.y=2.92; g.add(cap)
      return g
    }`,
    lodPolicy: 'auto',
  })
  expect(columnRes.manifest.lods?.lod2.kind).toBe('mesh')

  const pedestalRes = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.Group(), oak = new T.MeshStandardMaterial(); oak.name = 'slot_oak'
      const pts = [new T.Vector2(0.01,0),new T.Vector2(0.38,0),new T.Vector2(0.36,0.06),new T.Vector2(0.14,0.14),new T.Vector2(0.1,0.42),new T.Vector2(0.16,0.68),new T.Vector2(0.01,0.72)]
      g.add(new T.Mesh(new T.LatheGeometry(pts, 48), oak))
      const top = new T.Mesh(new T.CylinderGeometry(0.62, 0.62, 0.05, 64, 4), oak); top.position.y=0.745; g.add(top)
      return g
    }`,
    lodPolicy: 'auto',
  })
  expect(pedestalRes.manifest.lods?.lod2.kind).toBe('mesh')

  const singleLathePedestalRes = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.Group(), oak = new T.MeshStandardMaterial(); oak.name = 'slot_oak'
      const pts = [
        new T.Vector2(0.01, 0.0), new T.Vector2(0.38, 0.0), new T.Vector2(0.34, 0.05),
        new T.Vector2(0.14, 0.18), new T.Vector2(0.11, 0.42), new T.Vector2(0.16, 0.68),
        new T.Vector2(0.28, 0.72), new T.Vector2(0.68, 0.72), new T.Vector2(0.69, 0.76),
        new T.Vector2(0.01, 0.76),
      ]
      g.add(new T.Mesh(new T.LatheGeometry(pts, 64), oak))
      for (let i = 0; i < 20; i++) {
        const a = (i / 20) * Math.PI * 2
        const f = new T.Mesh(new T.CylinderGeometry(0.012, 0.012, 0.48, 12, 3), oak)
        f.position.set(Math.cos(a) * 0.125, 0.42, Math.sin(a) * 0.125)
        g.add(f)
      }
      return g
    }`,
    lodPolicy: 'auto',
  })
  expect(singleLathePedestalRes.manifest.lods?.lod2.kind).toBe('mesh')

  const diskRes = await compileGeometryScript({
    code: 'export function build({THREE:T}){return new T.Mesh(new T.CylinderGeometry(1,1,0.04,48,1),new T.MeshStandardMaterial())}',
    lodPolicy: 'auto',
  })
  expect(diskRes.manifest.lods?.lod2.kind).toBe('mesh')
})
