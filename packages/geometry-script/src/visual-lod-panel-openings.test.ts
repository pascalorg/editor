import { expect, test } from 'bun:test'
import {
  compileAuto,
  countBlocked,
  expectSightlines,
  frontRay,
  glbCodec,
  type Ray,
  REUSE_LOD1,
  radialRay,
  replayLods,
  tierScene,
} from './visual-lod.testkit'
import { encodeVisualLods } from './visual-lod-encode'

const GRID = Array.from(
  { length: 135 },
  (_, i) => [0.19 + Math.floor(i / 9) * 0.065, 0.14 + (i % 9) * 0.09] as const,
)
const gridRays = (dx = 0, dy = 0) => GRID.map(([x, y]) => frontRay(x + dx, y + dy))

/** A zero-thickness screen with a 15 x 9 grid of holes, each outlined by `corners` around its centre. */
const screen = (halfWidth: number, corners: readonly (readonly [number, number])[]) =>
  `export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-${halfWidth}, 0); s.lineTo(${halfWidth}, 0); s.lineTo(${halfWidth}, 1); s.lineTo(-${halfWidth}, 1); s.closePath()
    for (const [cx, cy] of ${JSON.stringify(GRID)}) {
      const h = new T.Path(${JSON.stringify(corners)}.map(([x, y]) => new T.Vector2(cx + x, cy + y)))
      h.closePath(); s.holes.push(h)
    }
    return new T.Mesh(new T.ShapeGeometry(s), new T.MeshStandardMaterial({ side: T.DoubleSide }))
  }`

test.each([
  ['2.5 mm holes in a 4 km screen', 2000, 0.00125, 0.00125],
  ['0.15 x 12 mm slits in a 200 m screen', 100, 0.000075, 0.006],
])('%s stay open from the script and from its GLB', async (_, halfWidth, rx, ry) => {
  const build = await compileAuto(
    screen(halfWidth, [
      [-rx, -ry],
      [rx, -ry],
      [rx, ry],
      [-rx, ry],
    ]),
  )
  const solid = [frontRay(-halfWidth * 0.25, 0.5)]
  await expectSightlines(build, gridRays(), solid)

  const { lods, sidecars } = await encodeVisualLods(build.glb, [], glbCodec.encode, glbCodec.hash)
  const fromGlb = { glb: build.glb, manifest: { lods }, sidecars }
  await expectSightlines(fromGlb, gridRays(), solid, undefined, ['lod1', 'lod2'])
})

test('concave U apertures stay open around their solid tongue', async () => {
  const build = await compileAuto(
    screen(1.2, [
      [-0.014, -0.014],
      [0.014, -0.014],
      [0.014, 0.014],
      [0.008, 0.014],
      [0.008, -0.008],
      [-0.008, -0.008],
      [-0.008, 0.014],
      [-0.014, 0.014],
    ]),
  )
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  const slots = [...gridRays(0, -0.011), ...gridRays(-0.011, 0.005), ...gridRays(0.011, 0.005)]
  await expectSightlines(build, slots, gridRays(0, 0.005))
})

const backedU = (width: number, x: number) => `export function build({ THREE: T }) {
  const s = new T.Shape(); s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
  const h = new T.Path()
  h.moveTo(-0.3, 0.2); h.lineTo(0.3, 0.2); h.lineTo(0.3, 0.8); h.lineTo(0.2, 0.8)
  h.lineTo(0.2, 0.3); h.lineTo(-0.2, 0.3); h.lineTo(-0.2, 0.8); h.lineTo(-0.3, 0.8); h.closePath()
  s.holes.push(h)
  const front = new T.Mesh(new T.ShapeGeometry(s), new T.MeshStandardMaterial({ side: T.DoubleSide }))
  const back = new T.Mesh(new T.BoxGeometry(${width}, 1, 0.02), new T.MeshStandardMaterial()); back.position.set(${x}, 0.5, -0.01)
  const g = new T.Group(); g.add(front, back); return g
}`

test('a U aperture gets a proxy only when its backing covers the whole outline', async () => {
  const full = await compileAuto(backedU(2.4, 0))
  expect(full.manifest.lods?.lod2.kind).toBe('mesh')

  const partial = await compileAuto(backedU(1.4, 0.5))
  expect(partial.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  expect(countBlocked(await tierScene(partial, 'lod2'), [frontRay(-0.25, 0.55)])).toBe(0)
})

/** A 40 m wall with a 12 mm hole, closed from the front by `plates` of [width, height, x, y, segments]. */
const backedWall = (
  plates: readonly (readonly number[])[],
) => `export function build({ THREE: T }) {
  const s = new T.Shape()
  s.moveTo(-20, 0); s.lineTo(20, 0); s.lineTo(20, 1); s.lineTo(-20, 1); s.closePath()
  const h = new T.Path()
  h.moveTo(-0.006, 0.494); h.lineTo(0.006, 0.494); h.lineTo(0.006, 0.506); h.lineTo(-0.006, 0.506); h.closePath()
  s.holes.push(h)
  const g = new T.Group()
  g.add(new T.Mesh(new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false }).translate(0, 0, -0.02), new T.MeshStandardMaterial()))
  for (const [w, h, x, y, sx, sy] of ${JSON.stringify(plates)}) {
    const plate = new T.Mesh(new T.BoxGeometry(w, h, 0.004, sx, sy, 1), new T.MeshStandardMaterial())
    plate.position.set(x, y, 0.022); g.add(plate)
  }
  return g
}`

test.each([
  ['8 mm', [40, 0.498, 0, 0.249, 120, 3], [19.998, 0.502, -10.001, 0.749, 1, 1], [0.002, 0.502]],
  ['4 mm', [40, 0.502, 0, 0.251, 120, 3], [20.002, 0.498, -9.999, 0.751, 1, 1], [0.004, 0.504]],
] as const)(
  'an uncovered %s corner of a hole in a 40 m wall stays open',
  async (_, below, left, [x, y]) => {
    const build = await compileAuto(backedWall([below, left]))
    expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
    await expectSightlines(build, [frontRay(x, y)], [frontRay(-0.004, 0.496)])
  },
)

test('a fully covered hole in a 40 m wall still gets a proxy', async () => {
  const build = await compileAuto(backedWall([[40, 1, 0, 0.5, 120, 3]]))
  expect(build.manifest.lods?.lod2.kind).toBe('mesh')
})

test.each([0.02, 0.2])('a 60 mm hole between four %d m deep blocks stays open', async (depth) => {
  const build = await compileAuto(`export function build({ THREE: T, lib }) {
    const parts = []
    for (const s of [-1, 1]) {
      parts.push(new T.BoxGeometry(0.97, 1, ${depth}, 80, 1, 1).translate(s * 0.515, 0.5, 0))
      parts.push(new T.BoxGeometry(0.06, 0.47, ${depth}, 1, 80, 1).translate(0, 0.5 + s * 0.265, 0))
    }
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), new T.MeshStandardMaterial())
  }`)
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  const open: Ray[] = []
  for (const x of [-0.005, 0, 0.005]) {
    for (const y of [0.495, 0.5, 0.505]) open.push(frontRay(x, y))
  }
  await expectSightlines(build, open, [frontRay(-0.13, 0.5)])
  expect((await replayLods(build)).lod2).toEqual(REUSE_LOD1)
})

/** Four plates turned 45 degrees around (0.017, 0.517), leaving a diamond `gap` wide between them. */
const diamondPlates = (gap: number, step: number, depth: number, z: number, segments = 1) =>
  `for (let i = 0; i < 4; i++) {
    parts.push(
      new T.BoxGeometry(0.24, 0.4 + i * ${step}, ${depth}, 1, 1, ${segments})
        .translate(0.12 + ${gap / 2}, 0, 0)
        .rotateZ(Math.PI * (0.25 + i * 0.5))
        .translate(0.017, 0.517, ${z})
        .toNonIndexed(),
    )
  }`
const diamondCentre = [frontRay(0.017, 0.517)]
const diamondEdge = [frontRay(0, 0.5)]

const backedWallWithDiamond = (gap: number) => `export function build({ THREE: T, lib }) {
  const s = new T.Shape()
  s.moveTo(-20, 0); s.lineTo(20, 0); s.lineTo(20, 1); s.lineTo(-20, 1); s.closePath()
  const h = new T.Path()
  h.moveTo(-0.1, 0.4); h.lineTo(0.1, 0.4); h.lineTo(0.1, 0.6); h.lineTo(-0.1, 0.6); h.closePath()
  s.holes.push(h)
  const parts = [new T.ExtrudeGeometry(s, { depth: 0.04, bevelEnabled: false }).translate(0, 0, -0.02)]
  ${diamondPlates(gap, 0.017, 0.004, 0.022, 24)}
  return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), new T.MeshStandardMaterial())
}`

test('a 2 mm diamond between angled backing plates stays open; closing it restores the proxy', async () => {
  const open = await compileAuto(backedWallWithDiamond(0.002))
  expect(open.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  await expectSightlines(open, diamondCentre, diamondEdge)

  const sealed = await compileAuto(backedWallWithDiamond(-0.001))
  expect(sealed.manifest.lods?.lod2).toMatchObject({ kind: 'mesh', cost: { storedTriangles: 12 } })
  expect(countBlocked(await tierScene(sealed, 'lod2'), diamondEdge)).toBe(1)
})

test('a 4 mm diamond in free-standing thin plates stays open', async () => {
  const build = await compileAuto(`export function build({ THREE: T, lib }) {
    const parts = [new T.BoxGeometry(2.0, 0.1, 0.02).translate(0, 0.05, 0).toNonIndexed()]
    ${diamondPlates(0.004, 0.01, 0.02, 0)}
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), new T.MeshStandardMaterial())
  }`)
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  await expectSightlines(build, diamondCentre, [frontRay(0.5, 0.05)])
})

// The boss crosses the intersection pass's face budgets, where it must refuse the proxy rather than skip the check.
test.each([
  [0.004, 480],
  [0.004, 520],
  [0.002, 520],
  [0.002, 1500],
  [0.004, 4500],
])('a %d m diamond stays open beside a %d-segment boss', async (gap, segments) => {
  const build = await compileAuto(`export function build({ THREE: T, lib }) {
    const parts = []
    for (const f of [-1, 1]) {
      parts.push(new T.BoxGeometry(0.9, 1, 0.02).translate(f * 0.55, 0.5, 0).toNonIndexed())
      parts.push(new T.BoxGeometry(0.4, 0.4, 0.02).translate(0, 0.5 + f * 0.3, 0).toNonIndexed())
    }
    ${diamondPlates(gap, 0.017, 0.02, 0)}
    parts.push(
      new T.CylinderGeometry(0.07, 0.07, 0.02, ${segments}, 1).rotateX(Math.PI / 2).translate(-0.48, 0.21, 0).toNonIndexed(),
    )
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), new T.MeshStandardMaterial())
  }`)
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  await expectSightlines(build, diamondCentre, diamondEdge)
})

const backedCylinder = (gap: number) => `export function build({ THREE: T, lib }) {
  const n = 64, rows = 12
  const g = new T.CylinderGeometry(0.6, 0.6, 1, n, rows, false).translate(0, 0.5, 0)
  const idx = Array.from(g.index.array), kept = [], tabs = []
  for (let x = 0; x < n; x++) for (let y = 0; y < rows; y++) {
    if (x % 16 === 0 && y === 4) {
      const th = (x + 0.5) / n * Math.PI * 2, yc = 1 - (y + 0.5) / rows
      for (let j = 0; j < 4; j++) {
        tabs.push(
          new T.BoxGeometry(0.06, 0.19, 0.00024)
            .translate(0.03 + ${gap / 2}, 0, 0)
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
  const m = new T.MeshStandardMaterial({ side: T.DoubleSide })
  return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries([g.toNonIndexed(), ...tabs]), m)
}`

test('angled plates behind curved windows leave 2-3 mm gaps open; closing them restores the proxy', async () => {
  const at = (y: number) => [0, 16, 32, 48].map((i) => radialRay(i, 64, y))
  for (const gap of [0.002, 0.003]) {
    const build = await compileAuto(backedCylinder(gap))
    expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
    await expectSightlines(build, at(0.625 + 1 / 96), at(0.625), 0.4)
  }
  const sealed = await compileAuto(backedCylinder(-0.0001))
  expect(sealed.manifest.lods?.lod2).toMatchObject({ kind: 'mesh', cost: { storedTriangles: 12 } })
  expect(countBlocked(await tierScene(sealed, 'lod2'), at(0.625), 0.4)).toBe(4)
})
