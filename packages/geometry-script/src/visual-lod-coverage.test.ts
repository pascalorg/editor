import { expect, test } from 'bun:test'
import { Box3, type Mesh, Raycaster, Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { runAutoLodPass } from './asset-compiler-pipeline'
import { compileGeometryScript } from './compile'

const yAxis = new Vector3(0, 1, 0)

function boxCenterShift(buildMesh: () => Mesh | import('three').Group) {
  const obj = buildMesh()
  obj.updateMatrixWorld(true)
  const box = new Box3().setFromObject(obj)
  const center = box.getCenter(new Vector3())
  return new Vector3(-center.x, -box.min.y, -center.z)
}

async function openLodScene(result: Awaited<ReturnType<typeof compileGeometryScript>>) {
  const lod2 = result.manifest.lods?.lod2
  expect(lod2).toEqual({ kind: 'reuse', level: 1 })
  const lod1 = result.manifest.lods?.lod1
  const bytes = lod1?.kind === 'mesh' ? result.sidecars![lod1.artifact]! : result.glb
  return (await new GLTFLoader().parseAsync(bytes, '')).scene
}

test('per-wing merged L-corner and 2-material L-corner stay open at LOD2 across rotations and GLB replay', async () => {
  const { BoxGeometry, Group, Mesh } = await import('three')
  for (const deg of [0, 10, 15, 45]) {
    const rad = (deg * Math.PI) / 180
    const shift = boxCenterShift(() => {
      const g = new Group()
      g.rotation.y = rad
      const bar = (x: number, y: number, z: number, w: number, h: number, d: number) => {
        const m = new Mesh(new BoxGeometry(w, h, d))
        m.position.set(x, y, z)
        g.add(m)
      }
      for (const y of [0.05, 0.95]) {
        bar(0, y, -0.72, 1.5, 0.1, 0.06)
        bar(-0.72, y, 0, 0.06, 0.1, 1.5)
      }
      bar(-0.72, 0.5, -0.72, 0.06, 1, 0.06)
      bar(0.72, 0.5, -0.72, 0.06, 1, 0.06)
      bar(-0.72, 0.5, 0.72, 0.06, 1, 0.06)
      return g
    })
    const code = `export function build({ THREE: T, lib }) {
      const g = new T.Group(); g.rotation.y = ${rad}
      const mk = (x, y, z, w, h, d) => new T.BoxGeometry(w, h, d).translate(x, y, z)
      const w1 = [], w2 = []
      for (const y of [.05, .95]) { w1.push(mk(0, y, -.72, 1.5, .1, .06)); w2.push(mk(-.72, y, 0, .06, .1, 1.5)) }
      w1.push(mk(-.72, .5, -.72, .06, 1, .06), mk(.72, .5, -.72, .06, 1, .06))
      w2.push(mk(-.72, .5, -.72, .06, 1, .06), mk(-.72, .5, .72, .06, 1, .06))
      for (let i = 0; i < 9; i++) {
        w1.push(mk(-.525 + i * .15, .5, -.72, .06, .8, .045))
        w2.push(mk(-.72, .5, -.525 + i * .15, .045, .8, .06))
      }
      const m1 = new T.MeshStandardMaterial(); m1.name = 'slot_wing1'
      const m2 = new T.MeshStandardMaterial(); m2.name = 'slot_wing2'
      g.add(
        new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(w1), m1),
        new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(w2), m2),
      )
      return g
    }`
    const res = await compileGeometryScript({ code, lodPolicy: 'auto' })
    const scene = await openLodScene(res)
    const dirZ = new Vector3(0, 0, -1).applyAxisAngle(yAxis, rad)
    const dirX = new Vector3(-1, 0, 0).applyAxisAngle(yAxis, rad)
    for (let i = 0; i < 9; i++) {
      const gz = new Vector3(-0.6 + i * 0.15, 0.5, 0).applyAxisAngle(yAxis, rad).add(shift)
      const gx = new Vector3(0, 0.5, -0.6 + i * 0.15).applyAxisAngle(yAxis, rad).add(shift)
      expect(new Raycaster(gz, dirZ).intersectObject(scene, true)).toHaveLength(0)
      expect(new Raycaster(gx, dirX).intersectObject(scene, true)).toHaveLength(0)
    }
    if (deg === 10) {
      const reloaded = (await new GLTFLoader().parseAsync(res.glb, '')).scene
      reloaded.updateMatrixWorld(true)
      const replay = await runAutoLodPass(reloaded, res.glb, { lodPolicy: 'auto' })
      expect(replay?.lods.lod2).toEqual({ kind: 'reuse', level: 1 })
    }
  }

  const twoMatCode = `export function build({ THREE: T, lib }) {
    const g = new T.Group(); g.rotation.y = ${(10 * Math.PI) / 180}
    const mk = (x, y, z, w, h, d) => new T.BoxGeometry(w, h, d).translate(x, y, z)
    const r1 = [], p1 = [], r2 = [], p2 = []
    for (const y of [.05, .95]) { r1.push(mk(0, y, -.72, 1.5, .1, .06)); r2.push(mk(-.72, y, 0, .06, .1, 1.5)) }
    r1.push(mk(-.72, .5, -.72, .06, 1, .06), mk(.72, .5, -.72, .06, 1, .06))
    r2.push(mk(-.72, .5, -.72, .06, 1, .06), mk(-.72, .5, .72, .06, 1, .06))
    for (let i = 0; i < 9; i++) {
      p1.push(mk(-.525 + i * .15, .5, -.72, .06, .8, .045))
      p2.push(mk(-.72, .5, -.525 + i * .15, .045, .8, .06))
    }
    const railMat = new T.MeshStandardMaterial(); railMat.name = 'slot_rails'
    const picketMat = new T.MeshStandardMaterial(); picketMat.name = 'slot_pickets'
    g.add(
      new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(r1), railMat),
      new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(p1), picketMat),
      new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(r2), railMat),
      new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(p2), picketMat),
    )
    return g
  }`
  const twoMatRes = await compileGeometryScript({ code: twoMatCode, lodPolicy: 'auto' })
  expect(twoMatRes.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
})

test('2 perpendicular instanced slotted panels stay open across angles', async () => {
  const { BoxGeometry, Group, InstancedMesh, Matrix4, MeshStandardMaterial } = await import('three')
  for (const deg of [0, 10, 15]) {
    const rad = (deg * Math.PI) / 180
    const shift = boxCenterShift(() => {
      const g = new Group()
      g.rotation.y = rad
      const im = new InstancedMesh(
        new BoxGeometry(2.4, 1, 0.06).translate(0, 0.5, 0.03),
        new MeshStandardMaterial(),
        2,
      )
      im.setMatrixAt(0, new Matrix4().makeTranslation(0, 0, -1.23))
      im.setMatrixAt(1, new Matrix4().makeRotationY(Math.PI / 2).setPosition(-1.23, 0, 0))
      im.computeBoundingBox()
      g.add(im)
      return g
    })
    const code = `export function build({ THREE: T }) {
      const s = new T.Shape()
      s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
      for (let i = 0; i < 11; i++) {
        const cx = (i - 5) * .15, h = new T.Path()
        h.moveTo(cx - .0125, .1); h.lineTo(cx + .0125, .1); h.lineTo(cx + .0125, .9); h.lineTo(cx - .0125, .9); h.closePath()
        s.holes.push(h)
      }
      const geom = new T.ExtrudeGeometry(s, { depth: .06, bevelEnabled: false })
      const im = new T.InstancedMesh(geom, new T.MeshStandardMaterial(), 2)
      im.setMatrixAt(0, new T.Matrix4().makeTranslation(0, 0, -1.23))
      im.setMatrixAt(1, new T.Matrix4().makeRotationY(Math.PI / 2).setPosition(-1.23, 0, 0))
      im.instanceMatrix.needsUpdate = true
      const g = new T.Group(); g.rotation.y = ${rad}; g.add(im); return g
    }`
    const res = await compileGeometryScript({ code, lodPolicy: 'auto' })
    const scene = await openLodScene(res)
    const dirZ = new Vector3(0, 0, -1).applyAxisAngle(yAxis, rad)
    const dirX = new Vector3(-1, 0, 0).applyAxisAngle(yAxis, rad)
    for (let i = 0; i < 11; i++) {
      const offset = (i - 5) * 0.15
      for (const y of [0.2, 0.35, 0.5, 0.65, 0.8]) {
        const gz = new Vector3(offset, y, 0.5).applyAxisAngle(yAxis, rad).add(shift)
        const gx = new Vector3(0.5, y, -offset).applyAxisAngle(yAxis, rad).add(shift)
        expect(new Raycaster(gz, dirZ).intersectObject(scene, true)).toHaveLength(0)
        expect(new Raycaster(gx, dirX).intersectObject(scene, true)).toHaveLength(0)
      }
    }
  }
})

test('periodic narrow slits (81x10mm, 41x12mm, horizontal, 1x10mm, 2D grid) never alias into solid proxies', async () => {
  const slottedCode = (
    count: number,
    w: number,
    pitch: number,
    deg: number,
    horiz = false,
  ) => `export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
    for (let i = 0; i < ${count}; i++) {
      const h = new T.Path()
      if (${!horiz}) {
        const cx = (i - ${(count - 1) / 2}) * ${pitch}
        h.moveTo(cx - ${w / 2}, .1); h.lineTo(cx + ${w / 2}, .1); h.lineTo(cx + ${w / 2}, .9); h.lineTo(cx - ${w / 2}, .9); h.closePath()
      } else {
        const cy = .5 + (i - ${(count - 1) / 2}) * ${pitch}
        h.moveTo(-1.1, cy - ${w / 2}); h.lineTo(1.1, cy - ${w / 2}); h.lineTo(1.1, cy + ${w / 2}); h.lineTo(-1.1, cy + ${w / 2}); h.closePath()
      }
      s.holes.push(h)
    }
    const m = new T.Mesh(new T.ExtrudeGeometry(s, { depth: .06, bevelEnabled: false }), new T.MeshStandardMaterial())
    m.rotation.y = ${(deg * Math.PI) / 180}; return m
  }`

  for (const [count, w, pitch] of [
    [81, 0.01, 0.025],
    [41, 0.012, 0.05],
  ] as const) {
    for (const deg of [0, 10]) {
      const rad = (deg * Math.PI) / 180
      const res = await compileGeometryScript({
        code: slottedCode(count, w, pitch, deg),
        lodPolicy: 'auto',
      })
      const scene = await openLodScene(res)
      const dir = new Vector3(0, 0, -1).applyAxisAngle(yAxis, rad)
      for (const idx of [0, 10, 20, Math.floor(count / 2), count - 1]) {
        const cx = (idx - (count - 1) / 2) * pitch
        for (const y of [0.2, 0.5, 0.8]) {
          const origin = new Vector3(cx, y, 1).applyAxisAngle(yAxis, rad)
          expect(new Raycaster(origin, dir).intersectObject(scene, true)).toHaveLength(0)
        }
      }
    }
  }

  for (const code of [
    slottedCode(31, 0.01, 0.025, 0, true),
    slottedCode(1, 0.01, 0.1, 0, false),
    `export function build({ THREE: T }) {
      const s = new T.Shape(); s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
      for (let i = 0; i < 40; i++) for (let j = 0; j < 16; j++) {
        const cx = -1 + i * .05, cy = .1 + j * .05, h = new T.Path()
        h.moveTo(cx - .006, cy - .006); h.lineTo(cx + .006, cy - .006); h.lineTo(cx + .006, cy + .006); h.lineTo(cx - .006, cy + .006); h.closePath(); s.holes.push(h)
      }
      return new T.Mesh(new T.ExtrudeGeometry(s, { depth: .06, bevelEnabled: false }), new T.MeshStandardMaterial())
    }`,
  ]) {
    const res = await compileGeometryScript({ code, lodPolicy: 'auto' })
    expect(res.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
  }
})

test('solid panels/cabinets with front molding & solid merged L-cabinets retain mesh proxies while unbacked open frames reuse', async () => {
  for (const deg of [0, 5, 10]) {
    const rad = (deg * Math.PI) / 180
    const res = await compileGeometryScript({
      code: `export function build({ THREE: T, lib }) {
        const g = new T.Group(); g.rotation.y = ${rad}
        const m = new T.MeshStandardMaterial()
        const p = new T.Mesh(new T.BoxGeometry(2.4, 1, .06, 3, 3, 3), m); p.position.set(0, .5, 0)
        const frame = new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([
          new T.BoxGeometry(2.2, .06, .02).translate(0, .9, .04),
          new T.BoxGeometry(2.2, .06, .02).translate(0, .1, .04),
          new T.BoxGeometry(.06, .86, .02).translate(-1.07, .5, .04),
          new T.BoxGeometry(.06, .86, .02).translate(1.07, .5, .04),
        ]), m)
        g.add(p, frame); return g
      }`,
      lodPolicy: 'auto',
    })
    expect(res.manifest.lods?.lod2).toMatchObject({ kind: 'mesh', cost: { drawnTriangles: 24 } })
    const proxy = (
      await new GLTFLoader().parseAsync(
        res.sidecars![(res.manifest.lods!.lod2 as { artifact: string }).artifact]!,
        '',
      )
    ).scene
    const dir = new Vector3(0, 0, -1).applyAxisAngle(yAxis, rad)
    expect(
      new Raycaster(new Vector3(0, 0.5, 1).applyAxisAngle(yAxis, rad), dir).intersectObject(
        proxy,
        true,
      ),
    ).not.toBeEmpty()
  }

  const thickCab = await compileGeometryScript({
    code: `export function build({ THREE: T, lib }) {
      const g = new T.Group(); g.rotation.y = ${(5 * Math.PI) / 180}
      const m = new T.MeshStandardMaterial()
      const cab = new T.Mesh(new T.BoxGeometry(2.4, 1, .4, 3, 3, 3), m); cab.position.set(0, .5, 0)
      const frame = new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([
        new T.BoxGeometry(2.2, .06, .02).translate(0, .9, .21),
        new T.BoxGeometry(2.2, .06, .02).translate(0, .1, .21),
        new T.BoxGeometry(.06, .86, .02).translate(-1.07, .5, .21),
        new T.BoxGeometry(.06, .86, .02).translate(1.07, .5, .21),
      ]), m)
      g.add(cab, frame); return g
    }`,
    lodPolicy: 'auto',
  })
  expect(thickCab.manifest.lods?.lod2.kind).toBe('mesh')

  const openFrameOnly = await compileGeometryScript({
    code: `export function build({ THREE: T, lib }) {
      return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([
        new T.BoxGeometry(2.2, .06, .02).translate(0, .9, 0),
        new T.BoxGeometry(2.2, .06, .02).translate(0, .1, 0),
        new T.BoxGeometry(.06, .86, .02).translate(-1.07, .5, 0),
        new T.BoxGeometry(.06, .86, .02).translate(1.07, .5, 0),
      ]), new T.MeshStandardMaterial())
    }`,
    lodPolicy: 'auto',
  })
  expect(openFrameOnly.manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })

  const solidLCab = await compileGeometryScript({
    code: `export function build({ THREE: T, lib }) {
      return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([
        new T.BoxGeometry(2.0, .9, .5).translate(0, .45, -.75),
        new T.BoxGeometry(.5, .9, 2.0).translate(-.75, .45, 0),
      ]), new T.MeshStandardMaterial())
    }`,
    lodPolicy: 'auto',
  })
  expect(solidLCab.manifest.lods?.lod2.kind).toBe('mesh')
})
