import { expect, test } from 'bun:test'
import { Box3, BoxGeometry, Matrix4, Vector3 } from 'three'
import {
  compileAuto,
  expectSightlines,
  frontRay,
  type Ray,
  REUSE_LOD1,
  replayLods,
  Y_AXIS,
} from './visual-lod.testkit'

type Bar = readonly [
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  d: number,
  tiltX?: number,
]
type Form = 'meshes' | 'merged' | 'instanced'

const RADIANS = Math.PI / 180
const series = (count: number, at: (i: number) => number) =>
  Array.from({ length: count }, (_, i) => at(i))

/** Bars authored around the origin and turned `deg` about y, with `ray` in the authored frame. */
function barAsset(bars: readonly Bar[], deg: number, subdiv: number, form: Form = 'meshes') {
  const turn = deg * RADIANS
  const code = `export function build({ THREE: T, lib }) {
    const g = new T.Group(); g.rotation.y = ${turn}
    const m = new T.MeshStandardMaterial(), bars = ${JSON.stringify(bars)}
    const box = (w, h, d) => new T.BoxGeometry(w, h, d, ${subdiv}, ${subdiv}, ${subdiv})
    ${
      {
        meshes: `for (const [x, y, z, w, h, d, tilt = 0] of bars) {
          const bar = new T.Mesh(box(w, h, d), m); bar.position.set(x, y, z); bar.rotation.x = tilt; g.add(bar)
        }`,
        merged: `const parts = bars.map(([x, y, z, w, h, d, tilt = 0]) => box(w, h, d).rotateX(tilt).translate(x, y, z).rotateY(${turn}))
        return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), m)`,
        instanced: `const im = new T.InstancedMesh(box(1, 1, 1), m, bars.length), mat = new T.Matrix4()
        bars.forEach(([x, y, z, w, h, d], i) => im.setMatrixAt(i, mat.makeScale(w, h, d).setPosition(x, y, z)))
        g.add(im)`,
      }[form]
    }
    return g
  }`
  // The compiler stands the build on y = 0 and centres its footprint. An instanced mesh is measured
  // by its own box, turned as a whole.
  const instanced = form === 'instanced'
  const bounds = new Box3()
  for (const [x, y, z, w, h, d, tilt = 0] of bars) {
    const geometry = new BoxGeometry(w, h, d).rotateX(tilt).translate(x, y, z)
    if (!instanced) geometry.rotateY(turn)
    geometry.computeBoundingBox()
    bounds.union(geometry.boundingBox!)
  }
  if (instanced) bounds.applyMatrix4(new Matrix4().makeRotationY(turn))
  const centre = bounds.getCenter(new Vector3())
  const shift = new Vector3(-centre.x, -bounds.min.y, -centre.z)
  const ray = ([origin, direction]: Ray): Ray => [
    origin.clone().applyAxisAngle(Y_AXIS, turn).add(shift),
    direction.clone().applyAxisAngle(Y_AXIS, turn),
  ]
  return { code, ray }
}

const picketXs = series(16, (i) => (i - 7.5) * 0.15)
const pickets: Bar[] = [
  ...[0.05, 0.95].map((y): Bar => [0, y, 0, 2.4, 0.1, 0.06]),
  ...picketXs.map((x): Bar => [x, 0.5, 0, 0.06, 0.8, 0.045]),
]
const picketGaps = series(15, (i) => frontRay((i - 7) * 0.15, 0.5))
const picketHits = picketXs.map((x) => frontRay(x, 0.5))

const louverYs = series(10, (i) => 0.05 + i * 0.1)
const louvers = (tilt?: number) => louverYs.map((y): Bar => [0, y, 0, 2.4, 0.06, 0.045, tilt])
const louverGaps = series(9, (i) => frontRay(0, 0.1 + i * 0.1))
const louverHits = louverYs.map((y) => frontRay(0, y))

const feet = (y = 0.015) => [-1.1, 1.1].map((x): Bar => [x, y, 0, 0.12, 0.03, 0.26])

const RAILINGS: Record<string, { degs: number[]; bars: Bar[]; open: Ray[]; solid: Ray[] }> = {
  '60 mm pickets': { degs: [0, 5, 6], bars: pickets, open: picketGaps, solid: picketHits },
  'pickets on 260 mm feet': {
    degs: [0, 5],
    bars: [...pickets, ...feet()],
    open: picketGaps,
    solid: picketHits,
  },
  'louvers without posts': {
    degs: [0, 5],
    bars: louvers(),
    open: louverGaps,
    solid: louverHits,
  },
  'louvers tilted 15 degrees between posts': {
    degs: [0, 5],
    bars: [...[-1.17, 1.17].map((x): Bar => [x, 0.5, 0, 0.06, 1, 0.06]), ...louvers(15 * RADIANS)],
    open: louverGaps,
    solid: louverHits,
  },
  'three pickets beside a 2 m solid panel': {
    degs: [0, 5],
    bars: [
      ...[0.05, 0.95].map((y): Bar => [0, y, 0, 2.4, 0.1, 0.06]),
      [-0.2, 0.5, 0, 2, 0.8, 0.06],
      ...[0.95, 1.06, 1.17].map((x): Bar => [x, 0.5, 0, 0.06, 0.8, 0.045]),
    ],
    open: [0.86, 1.005, 1.115].map((x) => frontRay(x, 0.5)),
    solid: [0, 0.95, 1.06, 1.17].map((x) => frontRay(x, 0.5)),
  },
}

test.each(
  Object.entries(RAILINGS).flatMap(([name, { degs }]) => degs.map((deg) => [name, deg] as const)),
)('%s turned %d degrees stay open', async (name, deg) => {
  const { bars, open, solid } = RAILINGS[name]!
  for (const subdiv of [1, 4]) {
    const { code, ray } = barAsset(bars, deg, subdiv)
    const build = await compileAuto(code)
    expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
    await expectSightlines(build, open.map(ray), solid.map(ray))
  }
})

const wingOffsets = series(9, (i) => -0.525 + i * 0.15)
const cornerRailing: Bar[] = [
  ...[0.05, 0.95].flatMap((y): Bar[] => [
    [0, y, -0.72, 1.5, 0.1, 0.06],
    [-0.72, y, 0, 0.06, 0.1, 1.5],
  ]),
  [-0.72, 0.5, -0.72, 0.06, 1, 0.06],
  [0.72, 0.5, -0.72, 0.06, 1, 0.06],
  [-0.72, 0.5, 0.72, 0.06, 1, 0.06],
  ...wingOffsets.flatMap((o): Bar[] => [
    [o, 0.5, -0.72, 0.06, 0.8, 0.045],
    [-0.72, 0.5, o, 0.045, 0.8, 0.06],
  ]),
]
/** From the corner's inside, through both wings. */
const wingRays = (offsets: number[]) =>
  offsets.flatMap((o): Ray[] => [
    [new Vector3(o, 0.5, 0), new Vector3(0, 0, -1)],
    [new Vector3(0, 0.5, o), new Vector3(-1, 0, 0)],
  ])

test.each<[Form, number, number]>([
  ...[0, 8, 10, 15].flatMap((deg) => [1, 4].map((s): [Form, number, number] => ['meshes', deg, s])),
  ...[0, 10, 15, 45].flatMap((deg) =>
    [1, 4].map((s): [Form, number, number] => ['merged', deg, s]),
  ),
  ...[0, 10, 15].map((deg): [Form, number, number] => ['instanced', deg, 1]),
])(
  'an L-shaped railing as %s, turned %d degrees at %d subdivisions, stays open',
  async (form, deg, subdiv) => {
    const { code, ray } = barAsset(cornerRailing, deg, subdiv, form)
    const build = await compileAuto(code)
    expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
    const gaps = wingRays(series(9, (i) => -0.6 + i * 0.15))
    await expectSightlines(build, gaps.map(ray), wingRays(wingOffsets).map(ray))
    if (form === 'merged' && deg === 10 && subdiv === 1) {
      expect((await replayLods(build)).lod2).toEqual(REUSE_LOD1)
    }
  },
)

test('a bench of round slats keeps its gaps when replayed from its GLB', async () => {
  const build = await compileAuto(`export function build({ THREE: T }) {
    const g = new T.Group(), m = new T.MeshStandardMaterial()
    for (const x of [-.75, 0, .75]) for (const z of [-.2, .2]) {
      const leg = new T.Mesh(new T.CylinderGeometry(.025, .02, .44, 16, 4), m)
      leg.position.set(x, .22, z); g.add(leg)
    }
    for (let i = 0; i < 18; i++) {
      const slat = new T.Mesh(new T.CylinderGeometry(.011, .011, 1.8, 12, 2), m)
      slat.rotation.z = Math.PI / 2; slat.position.set(0, .45, -.24 + (i / 17) * .48); g.add(slat)
    }
    return g
  }`)
  expect((await replayLods(build)).lod2).toEqual(REUSE_LOD1)
})

const circle = (x: number, r: number) =>
  `{ const h = new T.Path(); h.absarc(${x}, 0.5, ${r}, 0, Math.PI * 2, true); s.holes.push(h) }`

test.each<[string, string, number[]]>([
  ['one 660 mm circle', circle(0, 0.33), [-0.2, -0.1, 0, 0.1, 0.2]],
  [
    'three 360 mm circles',
    circle(-0.6, 0.18) + circle(0, 0.18) + circle(0.6, 0.18),
    [-0.6, 0, 0.6],
  ],
  ['one 80 mm circle', circle(0, 0.04), [0]],
  [
    'one 30 mm slot',
    's.holes.push(new T.Path([[-.015, .1], [.015, .1], [.015, .9], [-.015, .9], [-.015, .1]].map(([x, y]) => new T.Vector2(x, y))))',
    [0],
  ],
])('a panel with %s stays open', async (_, holes, xs) => {
  const build = await compileAuto(`export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-1.2, 0); s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
    ${holes}
    return new T.Mesh(new T.ExtrudeGeometry(s, { depth: .06, bevelEnabled: false, curveSegments: 24 }), new T.MeshStandardMaterial())
  }`)
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  await expectSightlines(
    build,
    xs.map((x) => frontRay(x, 0.5)),
    [frontRay(-1.1, 0.5)],
  )
})

test('an archway cut from the foot of a wall stays open', async () => {
  const build = await compileAuto(`export function build({ THREE: T }) {
    const s = new T.Shape()
    s.moveTo(-1.2, 0); s.lineTo(-.225, 0); s.lineTo(-.225, .7); s.lineTo(.225, .7); s.lineTo(.225, 0)
    s.lineTo(1.2, 0); s.lineTo(1.2, 1); s.lineTo(-1.2, 1); s.closePath()
    return new T.Mesh(new T.ExtrudeGeometry(s, { depth: .06, bevelEnabled: false }), new T.MeshStandardMaterial())
  }`)
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
  await expectSightlines(build, [frontRay(0, 0.35)], [frontRay(-0.7, 0.35)])
})

// Without these, a checker that calls everything open would pass every test above.
const panel = (y: number): Bar => [0, y, 0, 2.4, 1, 0.06]
test.each<[string, number, Bar[]]>([
  ['a panel', 10, [panel(0.5)]],
  ['a panel around its feet', 0, [panel(0.5), ...feet()]],
  ['a panel around its feet', 5, [panel(0.5), ...feet()]],
  ['a panel standing on its feet', 5, [panel(0.53), ...feet()]],
])('%s turned %d degrees keeps a solid proxy', async (_, deg, bars) => {
  const build = await compileAuto(barAsset(bars, deg, 3).code)
  expect(build.manifest.lods?.lod2.kind).toBe('mesh')
})

test('a 108-triangle panel gets a 12-triangle proxy', async () => {
  const build = await compileAuto(barAsset([panel(0.5)], 0, 3).code)
  expect(build.manifest.lods?.lod0.drawnTriangles).toBe(108)
  expect(build.manifest.lods?.lod2).toMatchObject({ kind: 'mesh', cost: { drawnTriangles: 12 } })
})

test.each([8, 9, 10, 12, 16, 40])(
  'a flat plane in %d segments keeps a solid proxy',
  async (segments) => {
    const build = await compileAuto(`export function build({ THREE: T }) {
    return new T.Mesh(new T.PlaneGeometry(2.4, 1, ${segments}, ${segments}), new T.MeshStandardMaterial())
  }`)
    expect(build.manifest.lods?.lod2.kind).toBe('mesh')
  },
)

test.each([
  [
    'a pedestal table',
    '[[.6, .6, .05, 24, .75], [.08, .08, .7, 16, .375], [.3, .3, .05, 24, .025]]',
  ],
  ['a column', '[[.25, .25, 3, 32, 0]]'],
])('%s keeps a solid proxy', async (_, cylinders) => {
  const build = await compileAuto(`export function build({ THREE: T }) {
    const g = new T.Group(), m = new T.MeshStandardMaterial()
    for (const [top, bottom, height, segments, y] of ${cylinders}) {
      const part = new T.Mesh(new T.CylinderGeometry(top, bottom, height, segments), m)
      part.position.y = y; g.add(part)
    }
    return g
  }`)
  expect(build.manifest.lods?.lod2.kind).toBe('mesh')
})
