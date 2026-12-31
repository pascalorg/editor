import { expect, test } from 'bun:test'
import { Vector3 } from 'three'
import {
  compileAuto,
  countBlocked,
  expectSightlines,
  frontRay,
  type Ray,
  REUSE_LOD1,
  radialRay,
  replayLods,
  tierScene,
} from './visual-lod.testkit'

/** Drops the wall quads of a capped cylinder `g` where `isWindow(x, y)` holds. */
const cutWindows = (n: number, rows: number, isWindow: string) => `
  const g = new T.CylinderGeometry(0.6, 0.6, 1, ${n}, ${rows}, false).translate(0, 0.5, 0)
  const windows = [], idx = Array.from(g.index.array), kept = []
  for (let x = 0; x < ${n}; x++) for (let y = 0; y < ${rows}; y++) {
    if (${isWindow}) {
      windows.push([((x + 0.5) / ${n}) * Math.PI * 2, 1 - (y + 0.5) / ${rows}])
      continue
    }
    const offset = (x * ${rows} + y) * 6
    for (let k = 0; k < 6; k++) kept.push(idx[offset + k])
  }
  for (let i = ${n * rows * 6}; i < idx.length; i++) kept.push(idx[i])
  g.clearGroups(); g.setIndex(kept)`

const perforated = (backing: string) => `export function build({ THREE: T, lib }) {
  ${cutWindows(64, 12, 'x % 4 === 0 && y % 3 === 1')}
  const shell = new T.Mesh(g, new T.MeshStandardMaterial({ side: T.DoubleSide }))
  ${backing}
  const grp = new T.Group(); grp.add(shell, back); return grp
}`
const tabbed = (offsets: string, size: number) =>
  perforated(`const tabs = []
  for (const [th, yc] of windows) for (const [dt, dy] of ${offsets}) {
    const a = th + dt
    tabs.push(new T.BoxGeometry(${size}, ${size}, 0.002).rotateY(a).translate(Math.sin(a) * 0.5993, yc + dy, Math.cos(a) * 0.5993).toNonIndexed())
  }
  const back = new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(tabs), new T.MeshStandardMaterial())`)

const windowRays = (dAngle: number, dy: number) => {
  const rays: Ray[] = []
  for (let x = 0; x < 64; x += 4) {
    for (let y = 1; y < 12; y += 3) {
      const a = ((x + 0.5) / 64) * Math.PI * 2 + dAngle
      const out = new Vector3(Math.sin(a), 0, Math.cos(a))
      rays.push([
        out
          .clone()
          .multiplyScalar(0.9)
          .setY(1 - (y + 0.5) / 12 + dy),
        out.negate(),
      ])
    }
  }
  return rays
}

test.each([
  ['one 4 mm tab', tabbed('[[0, 0]]', 0.004)],
  [
    'nine 2 mm tabs',
    tabbed('[-0.018, 0, 0.018].flatMap((dt) => [-0.02, 0, 0.02].map((dy) => [dt, dy]))', 0.002),
  ],
])('%s inside each window never counts as backing', async (_, code) => {
  const build = await compileAuto(code)
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  await expectSightlines(build, windowRays(0.015, 0.018), windowRays(0, 0), 0.4)
})

test('a perforated cylinder over a solid one keeps its proxy', async () => {
  const build = await compileAuto(
    perforated(
      'const back = new T.Mesh(new T.CylinderGeometry(0.6, 0.6, 1, 64, 12, false).translate(0, 0.5, 0), new T.MeshStandardMaterial())',
    ),
  )
  expect(build.manifest.lods?.lod2.kind).toBe('mesh')
  expect(countBlocked(await tierScene(build, 'lod2'), windowRays(0.015, 0.018), 0.4)).toBe(64)
})

// The extra boxes take the component count across the 512 where the check switches to its spatial grid.
test.each([
  [0.02, 0],
  [0.004, 0],
  [0.004, 509],
  [0.004, 510],
  [0.004, 800],
])('opposing windows keep their %d m tabs with %d other components', async (tab, extra) => {
  const build = await compileAuto(`export function build({ THREE: T, lib }) {
    ${cutWindows(96, 24, 'x % 48 === 0 && y === 10')}
    const tabs = windows.map(([th, yc]) =>
      new T.BoxGeometry(${tab}, ${tab}, 0.002).rotateY(th).translate(Math.sin(th) * 0.5993, yc, Math.cos(th) * 0.5993).toNonIndexed())
    for (let i = 0; i < ${extra}; i++) {
      tabs.push(new T.BoxGeometry(0.006, 0.006, 0.003).translate((i % 24 - 11.5) * 0.021, 0.09 + Math.floor(i / 24) * 0.014, 0.1).toNonIndexed())
    }
    const m = new T.MeshStandardMaterial({ side: T.DoubleSide })
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([g.toNonIndexed(), ...tabs]), m)
  }`)
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  // The open rays leave through the opposite window; the solid ones stop short of it.
  await expectSightlines(
    build,
    [radialRay(0, 96, 0.549), radialRay(0, 96, 0.576)],
    [radialRay(0, 96, 0.5625, 0.4), radialRay(48, 96, 0.5625, 0.4)],
  )
})

const SQUARE_WITH_PEEPHOLE = `
  const s = new T.Shape()
  s.moveTo(-0.5, -0.5); s.lineTo(0.5, -0.5); s.lineTo(0.5, 0.5); s.lineTo(-0.5, 0.5); s.closePath()
  s.holes.push(new T.Path().setFromPoints(Array.from({ length: 16 }, (_, i) =>
    new T.Vector2(Math.cos((i / 8) * Math.PI) * 0.015, Math.sin((i / 8) * Math.PI) * 0.015))))`

test.each([
  [
    'bored through a solid cube',
    `return new T.Mesh(new T.ExtrudeGeometry(s, { depth: 1, bevelEnabled: false }).translate(0, 0, -0.5), new T.MeshStandardMaterial())`,
  ],
  [
    'in opposite walls of a hollow cube',
    `const m = new T.MeshStandardMaterial({ side: T.DoubleSide }), grp = new T.Group()
    grp.add(new T.Mesh(new T.ShapeGeometry(s).translate(0, 0, 0.5), m))
    grp.add(new T.Mesh(new T.ShapeGeometry(s).rotateY(Math.PI).translate(0, 0, -0.5), m))
    for (const [x, y, rx, ry] of [[0.5, 0, 0, 1], [-0.5, 0, 0, -1], [0, 0.5, -1, 0], [0, -0.5, 1, 0]]) {
      const side = new T.Mesh(new T.PlaneGeometry(1, 1), m)
      side.position.set(x, y, 0); side.rotation.set(rx * Math.PI / 2, ry * Math.PI / 2, 0); grp.add(side)
    }
    return grp`,
  ],
])('a 30 mm peephole %s stays open', async (_, body) => {
  const build = await compileAuto(
    `export function build({ THREE: T }) { ${SQUARE_WITH_PEEPHOLE}\n${body} }`,
  )
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  await expectSightlines(build, [frontRay(0, 0.5)], [frontRay(-0.3, 0.5)])
})

/** A drum on its side, a 28 mm peephole in each cap; `backX` shifts the rear one. */
const drum = (backX: number, rearFirst: boolean) => `export function build({ THREE: T, lib }) {
  const n = 64, parts = [new T.CylinderGeometry(0.5, 0.5, 1, n, 8, true).rotateX(Math.PI / 2).toNonIndexed()]
  const ring = (count, r, x) => Array.from({ length: count }, (_, j) => {
    const a = (2 * Math.PI * j) / count
    return new T.Vector2(r * Math.sin(a) + x, r * Math.cos(a))
  })
  for (const i of ${rearFirst ? '[1, 0]' : '[0, 1]'}) {
    const s = new T.Shape(ring(n, 0.5, 0)); s.closePath()
    const p = new T.Path(ring(16, 0.014, i ? -${backX} : 0)); p.closePath()
    s.holes.push(p)
    parts.push(new T.ShapeGeometry(s).translate(0, 0, 0.5).rotateY(i * Math.PI).toNonIndexed())
  }
  return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), new T.MeshStandardMaterial({ side: T.DoubleSide }))
}`

test.each([
  [0.006, false],
  [0.006, true],
  [0, false],
])('cap peepholes offset by %d m stay open (rear cap first: %p)', async (backX, rearFirst) => {
  const build = await compileAuto(drum(backX, rearFirst))
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  await expectSightlines(build, [frontRay(backX / 2, 0.5)], [frontRay(-0.13, 0.5)])
})

test.each(['0, 1', '1, 0'])(
  'a tube squared to four corner clusters keeps its peepholes (caps %s)',
  async (caps) => {
    const build = await compileAuto(`export function build({ THREE: T, lib }) {
    const parts = [new T.CylinderGeometry(0.5, 0.5, 1, 16, 8, true).rotateX(Math.PI / 2)]
    for (const i of [${caps}]) parts.push(new T.RingGeometry(0.014, 0.5, 16).translate(0, 0, 0.5).rotateY(i * Math.PI))
    const g = lib.BufferGeometryUtils.mergeGeometries(parts), p = g.attributes.position
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i)
      if (Math.hypot(x, y) < 0.4) continue
      const a = Math.atan2(y, x) + Math.PI / 16, q = Math.PI / 2, mid = (Math.floor(a / q) + 0.5) * q
      const b = mid + 0.04 * (a - mid)
      p.setXY(i, 0.5 * Math.cos(b), 0.5 * Math.sin(b))
    }
    return new T.Mesh(g, new T.MeshStandardMaterial({ side: T.DoubleSide }))
  }`)
    expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
    const y = 0.5 * Math.sin(Math.PI / 4 + (0.04 * 3 * Math.PI) / 16)
    const open: Ray[] = []
    for (const dx of [-0.005, 0, 0.005]) {
      for (const dy of [-0.005, 0, 0.005]) open.push(frontRay(dx, y + dy))
    }
    await expectSightlines(build, open, [frontRay(-0.13, y)])
    expect((await replayLods(build)).lod2).toEqual(REUSE_LOD1)
  },
)

test('an open tube merged with a distant 100 m block gets no proxy', async () => {
  const build = await compileAuto(`export function build({ THREE: T, lib }) {
    const tube = new T.LatheGeometry([new T.Vector2(0.4, 0), new T.Vector2(0.42, 0.5), new T.Vector2(0.4, 1)], 48).toNonIndexed()
    const giant = new T.BoxGeometry(100, 100, 100).translate(0, 50, 120).toNonIndexed()
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([tube, giant]), new T.MeshStandardMaterial({ side: T.DoubleSide }))
  }`)
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
})

test('a lathed pedestal merged with its flutes keeps a proxy from the script and from its GLB', async () => {
  const build = await compileAuto(`export function build({ THREE: T, lib }) {
    const profile = [[0.01, 0], [0.35, 0], [0.32, 0.06], [0.11, 0.14], [0.09, 0.68], [0.38, 0.72], [0.38, 0.76], [0.01, 0.76]]
    const parts = [new T.LatheGeometry(profile.map(([x, y]) => new T.Vector2(x, y)), 64).toNonIndexed()]
    for (let i = 0; i < 20; i++) {
      const a = (i / 20) * Math.PI * 2
      parts.push(new T.CylinderGeometry(0.012, 0.012, 0.52, 8).translate(Math.cos(a) * 0.095, 0.41, Math.sin(a) * 0.095).toNonIndexed())
    }
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), new T.MeshStandardMaterial())
  }`)
  expect(build.manifest.lods?.lod2.kind).toBe('mesh')
  expect((await replayLods(build)).lod2.kind).toBe('mesh')
})
