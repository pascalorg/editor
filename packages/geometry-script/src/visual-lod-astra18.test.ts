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

function makeTwinsCode(tabSize: number) {
  const tabExpr =
    tabSize > 0
      ? `tabs.push(new T.BoxGeometry(${tabSize}, ${tabSize}, 0.002).rotateY(th).translate(Math.sin(th) * 0.5993, yc, Math.cos(th) * 0.5993).toNonIndexed())`
      : ''
  return `export function build({ THREE: T, lib }) {
    const n = 96, rows = 24
    const g = new T.CylinderGeometry(0.6, 0.6, 1, n, rows, false).translate(0, 0.5, 0)
    const idx = Array.from(g.index.array), kept = [], tabs = []
    for (let x = 0; x < n; x++) for (let y = 0; y < rows; y++) {
      if (x % 48 === 0 && y === 10) {
        const th = (x + 0.5) / n * Math.PI * 2, yc = 1 - (y + 0.5) / rows
        ${tabExpr}
        continue
      }
      const offset = (x * rows + y) * 6
      for (let k = 0; k < 6; k++) kept.push(idx[offset + k])
    }
    for (let i = n * rows * 6; i < idx.length; i++) kept.push(idx[i])
    g.clearGroups(); g.setIndex(kept)
    const m = new T.MeshStandardMaterial({ side: T.DoubleSide }); m.name = 'slot_shell'
    const geo = tabs.length ? lib.BufferGeometryUtils.mergeGeometries([g.toNonIndexed(), ...tabs]) : g.toNonIndexed()
    return new T.Mesh(geo, m)
  }`
}

function makePlatesCode(side: number) {
  return `export function build({ THREE: T, lib }) {
    const n = 64, rows = 12
    const g = new T.CylinderGeometry(0.6, 0.6, 1, n, rows, false).translate(0, 0.5, 0)
    const idx = Array.from(g.index.array), kept = [], tabs = []
    for (let x = 0; x < n; x++) for (let y = 0; y < rows; y++) {
      if (x % 16 === 0 && y === 4) {
        const th = (x + 0.5) / n * Math.PI * 2, yc = 1 - (y + 0.5) / rows
        for (let j = 0; j < 4; j++) {
          tabs.push(
            new T.BoxGeometry(0.06, 0.19, 0.00024)
              .translate(0.03 + ${side / 2}, 0, 0)
              .rotateZ(Math.PI * (0.25 + j * 0.5))
              .translate(0, 1 / 96, 0.59927727)
              .rotateY(th)
              .translate(0, yc, 0)
              .toNonIndexed(),
          )
        }
        continue
      }
      const offset = (x * rows + y) * 6
      for (let k = 0; k < 6; k++) kept.push(idx[offset + k])
    }
    for (let i = n * rows * 6; i < idx.length; i++) kept.push(idx[i])
    g.clearGroups(); g.setIndex(kept)
    const m = new T.MeshStandardMaterial({ side: T.DoubleSide }); m.name = 'slot_shell'
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([g.toNonIndexed(), ...tabs]), m)
  }`
}

function makePanelCode(gap: number) {
  return `export function build({ THREE: T, lib }) {
    const s = new T.Shape()
    s.moveTo(-20, 0); s.lineTo(20, 0); s.lineTo(20, 1); s.lineTo(-20, 1); s.closePath()
    const h = new T.Path()
    h.moveTo(-0.1, 0.4); h.lineTo(0.1, 0.4); h.lineTo(0.1, 0.6); h.lineTo(-0.1, 0.6); h.closePath()
    s.holes.push(h)
    const parts = [new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false }).translate(0, 0, -0.02)]
    for (let i = 0; i < 4; i++) {
      parts.push(
        new T.BoxGeometry(0.24, 0.4 + i * 0.017, 0.004, 1, 1, 24)
          .translate(0.12 + ${gap / 2}, 0, 0)
          .rotateZ(Math.PI * (0.25 + i * 0.5))
          .translate(0.017, 0.517, 0.022)
          .toNonIndexed(),
      )
    }
    const m = new T.MeshStandardMaterial(); m.name = 'slot_metal'
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), m)
  }`
}

function makePostsCode(split: boolean, openEnded = false) {
  const count = split ? 1024 : 2048
  return `export function build({ THREE: T }) {
    const group = new T.Group(), g = new T.CylinderGeometry(0.1, 0.1, 1, 64, 8, ${openEnded})
    const m = new T.MeshStandardMaterial(); m.name = 'slot_post'
    for (let b = 0; b < ${2048 / count}; b++) {
      const im = new T.InstancedMesh(g, m, ${count}), mat = new T.Matrix4()
      for (let i = 0; i < ${count}; i++) {
        const j = i % 1024
        mat.makeRotationY(j * 0.013).scale(new T.Vector3(1 + 0.0002 * j, 1, 1))
          .setPosition((i % 64) * 0.35, 0.5, Math.floor((i + b * 1024) / 64) * 0.35)
        im.setMatrixAt(i, mat)
      }
      group.add(im)
    }
    return group
  }`
}

test('Astra #18 P1-1 & P2-1: opposing cylinder windows + tabs stay open and tabs survive at LOD1/LOD2 while lathe controls keep proxies', async () => {
  const openRays = [radialRay(0, 96, 0.5525), radialRay(0, 96, 0.5725)]
  const tabRays = [radialRay(0, 96, 0.5625, 0.4), radialRay(48, 96, 0.5625, 0.4)]

  for (const tabSize of [0.004, 0.02]) {
    const res = await compileGeometryScript({ code: makeTwinsCode(tabSize), lodPolicy: 'auto' })
    const { lod1, lod2 } = res.manifest.lods!
    expect(lod2).toEqual({ kind: 'reuse', level: 1 })
    const glb1 = lod1.kind === 'mesh' ? res.sidecars![lod1.artifact]! : res.glb
    for (const scene of [await decodeTier(res.glb), await decodeTier(glb1)]) {
      expect(blockedCount(scene, openRays)).toBe(0)
      expect(blockedCount(scene, tabRays)).toBe(2)
    }
  }

  const noTabRes = await compileGeometryScript({ code: makeTwinsCode(0), lodPolicy: 'auto' })
  expect(noTabRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  expect(blockedCount(await decodeTier(noTabRes.glb), openRays)).toBe(0)

  const boxPeepholeCode = `export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-0.5, -0.5); s.lineTo(0.5, -0.5); s.lineTo(0.5, 0.5); s.lineTo(-0.5, 0.5); s.closePath()
    const hole = new T.Path()
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2
      const x = Math.cos(a) * 0.015, y = Math.sin(a) * 0.015
      if (i === 0) hole.moveTo(x, y)
      else hole.lineTo(x, y)
    }
    hole.closePath()
    s.holes.push(hole)
    const g = new T.ExtrudeGeometry(s, { depth: 1, bevelEnabled: false }).translate(0, 0, -0.5)
    const pos = g.getAttribute('position')
    // Remove front and back hole triangles by using open cylinder box? ExtrudeGeometry builds a closed genus-1 box!
    return new T.Mesh(g, new T.MeshStandardMaterial())
  }`
  const peepRes = await compileGeometryScript({ code: boxPeepholeCode, lodPolicy: 'auto' })
  expect(peepRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })

  const diskBoxWithPeepholes = `export function build({ THREE: T }) {
    const g = new T.BoxGeometry(1, 1, 1, 1, 1, 1)
    const front = g.toNonIndexed()
    // Hollow box shell with two 16-gon circular holes on opposing z faces
    const s = new T.Shape()
    s.moveTo(-0.5, -0.5); s.lineTo(0.5, -0.5); s.lineTo(0.5, 0.5); s.lineTo(-0.5, 0.5); s.closePath()
    const hole = new T.Path()
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2
      const x = Math.cos(a) * 0.015, y = Math.sin(a) * 0.015
      if (i === 0) hole.moveTo(x, y)
      else hole.lineTo(x, y)
    }
    hole.closePath()
    s.holes.push(hole)
    const wallF = new T.ShapeGeometry(s).translate(0, 0, 0.5)
    const wallB = new T.ShapeGeometry(s).rotateY(Math.PI).translate(0, 0, -0.5)
    const m = new T.MeshStandardMaterial({ side: T.DoubleSide })
    const grp = new T.Group()
    grp.add(new T.Mesh(wallF, m), new T.Mesh(wallB, m))
    const side = new T.PlaneGeometry(1, 1)
    const s1 = new T.Mesh(side, m); s1.position.x = 0.5; s1.rotation.y = Math.PI / 2; grp.add(s1)
    const s2 = new T.Mesh(side, m); s2.position.x = -0.5; s2.rotation.y = -Math.PI / 2; grp.add(s2)
    const s3 = new T.Mesh(side, m); s3.position.y = 0.5; s3.rotation.x = -Math.PI / 2; grp.add(s3)
    const s4 = new T.Mesh(side, m); s4.position.y = -0.5; s4.rotation.x = Math.PI / 2; grp.add(s4)
    return grp
  }`
  const peepShellRes = await compileGeometryScript({
    code: diskBoxWithPeepholes,
    lodPolicy: 'auto',
  })
  expect(peepShellRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })

  const pedestalMergedCode = `export function build({ THREE: T }) {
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
  }`
  const pedRes = await compileGeometryScript({ code: pedestalMergedCode, lodPolicy: 'auto' })
  expect(pedRes.manifest.lods?.lod2.kind).toBe('mesh')
  const pedScene = await decodeTier(pedRes.glb)
  const pedStatic = await runAutoLodPass(pedScene, pedRes.glb, { lodPolicy: 'auto' })
  expect(pedStatic?.lods?.lod2.kind).toBe('mesh')

  const giantMergedBypassCode = `export function build({ THREE: T, lib }) {
    const tube = new T.LatheGeometry([new T.Vector2(0.4, 0), new T.Vector2(0.42, 0.5), new T.Vector2(0.4, 1)], 48).toNonIndexed()
    const giant = new T.BoxGeometry(100, 100, 100).translate(0, 50, 120).toNonIndexed()
    const m = new T.MeshStandardMaterial({ side: T.DoubleSide }); m.name = 'slot_shell'
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([tube, giant]), m)
  }`
  const bypassRes = await compileGeometryScript({ code: giantMergedBypassCode, lodPolicy: 'auto' })
  expect(bypassRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
})

test('Astra #18 P1-2 & P1-3: angled backing-plate intersections expose 2-4mm diamond gaps and preserve sealed controls', async () => {
  const plateOpenRays = [0, 16, 32, 48].map((i) => radialRay(i, 64, 0.625 + 1 / 96, 0.4))
  const plateSolidRays = [0, 16, 32, 48].map((i) => radialRay(i, 64, 0.625, 0.4))

  for (const side of [0.002, 0.003]) {
    const res = await compileGeometryScript({ code: makePlatesCode(side), lodPolicy: 'auto' })
    const { lod1, lod2 } = res.manifest.lods!
    expect(lod2).toEqual({ kind: 'reuse', level: 1 })
    const glb1 = lod1.kind === 'mesh' ? res.sidecars![lod1.artifact]! : res.glb
    for (const scene of [await decodeTier(res.glb), await decodeTier(glb1)]) {
      expect(blockedCount(scene, plateOpenRays)).toBe(0)
      expect(blockedCount(scene, plateSolidRays)).toBe(4)
    }
  }

  const sealedPlates = await compileGeometryScript({
    code: makePlatesCode(-0.0001),
    lodPolicy: 'auto',
  })
  expect(sealedPlates.manifest.lods?.lod2.kind).toBe('mesh')
  if (sealedPlates.manifest.lods?.lod2.kind === 'mesh') {
    expect(sealedPlates.manifest.lods.lod2.cost?.storedTriangles).toBe(12)
    expect(
      blockedCount(
        await decodeTier(sealedPlates.sidecars![sealedPlates.manifest.lods.lod2.artifact]!),
        plateSolidRays,
      ),
    ).toBe(4)
  }

  const panelOpenRay = [new Raycaster(new Vector3(0.017, 0.517, 1), new Vector3(0, 0, -1))]
  const panelSolidRay = [new Raycaster(new Vector3(0, 0.5, 1), new Vector3(0, 0, -1))]
  for (const gap of [0.004, 0.002]) {
    const res = await compileGeometryScript({ code: makePanelCode(gap), lodPolicy: 'auto' })
    const { lod1, lod2 } = res.manifest.lods!
    expect(lod2).toEqual({ kind: 'reuse', level: 1 })
    const glb1 = lod1.kind === 'mesh' ? res.sidecars![lod1.artifact]! : res.glb
    for (const scene of [await decodeTier(res.glb), await decodeTier(glb1)]) {
      expect(blockedCount(scene, panelOpenRay)).toBe(0)
      expect(blockedCount(scene, panelSolidRay)).toBe(1)
    }
  }

  const thinPlatesCode = `export function build({ THREE: T, lib }) {
    const parts = [new T.BoxGeometry(2.0, 0.1, 0.02).translate(0, 0.05, 0).toNonIndexed()]
    for (let i = 0; i < 4; i++) {
      parts.push(
        new T.BoxGeometry(0.24, 0.4 + i * 0.01, 0.02)
          .translate(0.12 + 0.002, 0, 0)
          .rotateZ(Math.PI * (0.25 + i * 0.5))
          .translate(0.017, 0.517, 0)
          .toNonIndexed(),
      )
    }
    const m = new T.MeshStandardMaterial(); m.name = 'slot_metal'
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), m)
  }`
  const thinRes = await compileGeometryScript({ code: thinPlatesCode, lodPolicy: 'auto' })
  expect(thinRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  expect(blockedCount(await decodeTier(thinRes.glb), panelOpenRay)).toBe(0)
  expect(
    blockedCount(await decodeTier(thinRes.glb), [
      new Raycaster(new Vector3(0.5, 0.05, 1), new Vector3(0, 0, -1)),
    ]),
  ).toBe(1)

  const sealedPanel = await compileGeometryScript({
    code: makePanelCode(-0.001),
    lodPolicy: 'auto',
  })
  expect(sealedPanel.manifest.lods?.lod2.kind).toBe('mesh')
  if (sealedPanel.manifest.lods?.lod2.kind === 'mesh') {
    expect(sealedPanel.manifest.lods.lod2.cost?.storedTriangles).toBe(12)
    expect(
      blockedCount(
        await decodeTier(sealedPanel.sidecars![sealedPanel.manifest.lods.lod2.artifact]!),
        panelSolidRay,
      ),
    ).toBe(1)
  }
})

test.each([
  [true, false],
  [false, false],
  [true, true],
] as const)(
  'instanced posts compile in under 5 s with split=%p and openEnded=%p',
  async (split, openEnded) => {
    const t0 = performance.now()
    const res = await compileGeometryScript({
      code: makePostsCode(split, openEnded),
      lodPolicy: 'auto',
    })
    const dt = performance.now() - t0
    expect(dt).toBeLessThan(5000)
    expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  },
)

test('both groups of rings share the 1,100-triangle LOD1 mesh with LOD2', async () => {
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
  const lod1 = ringsRes.manifest.lods?.lod1
  expect(lod1?.kind).toBe('mesh')
  if (lod1?.kind === 'mesh') {
    expect(lod1.cost?.storedTriangles).toBe(1100)
    expect([...lod1.slotIds].sort()).toEqual(['front', 'sides'])
  }
  expect(ringsRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
})
