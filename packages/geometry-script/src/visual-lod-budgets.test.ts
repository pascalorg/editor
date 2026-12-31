import { expect, test } from 'bun:test'
import { BoxGeometry, type BufferGeometry, ExtrudeGeometry, Mesh, Shape } from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { compileAuto, REUSE_LOD1, replayLods } from './visual-lod.testkit'
import { preservesMeshOpenings } from './visual-lod-openings'

// Each case once ran for tens of seconds or more: the opening checks grow with instances x faces unless
// they collapse equal transforms or give up in time. The limits separate that from a slow machine.
type Posts = {
  batches?: number
  /** How many different transforms the 2048 instances cycle through. */
  transforms?: number
  scaleStep?: number
  segments?: number
  rows?: number
  open?: 'none' | 'every' | 'alternate'
  shared?: boolean
  transparent?: boolean
}

function posts({
  batches = 1,
  transforms = 2048,
  scaleStep = 0,
  segments = 64,
  rows = 8,
  open = 'none',
  shared = false,
  transparent = false,
}: Posts) {
  const count = 2048 / batches
  const openEnded = { none: 'false', every: 'true', alternate: 'b % 2 === 0' }[open]
  return `export function build({ THREE: T }) {
    const m = new T.MeshStandardMaterial({ transparent: ${transparent}, opacity: ${transparent ? 0.5 : 1} })
    const post = (b) => new T.CylinderGeometry(0.1, 0.1, 1, ${segments}, ${rows}, ${openEnded})
    const group = new T.Group(), first = post(0)
    for (let b = 0; b < ${batches}; b++) {
      const im = new T.InstancedMesh(${shared} ? first : post(b), m, ${count}), mat = new T.Matrix4()
      for (let i = 0; i < ${count}; i++) {
        const j = i % ${transforms}
        mat.makeRotationY(j * 0.013).scale(new T.Vector3(1 + ${scaleStep} * j, 1, 1))
          .setPosition((i % 64) * 0.35, 0.5, Math.floor((i + b * ${count}) / 64) * 0.35)
        im.setMatrixAt(i, mat)
      }
      group.add(im)
    }
    return group
  }`
}

const CI_TIME_SCALE = process.env.CI ? 3 : 1

test.each<[string, number, Posts]>([
  ['transparent posts', 2000, { segments: 24, rows: 1, transparent: true }],
  ['rotated posts', 5000, { segments: 48 }],
  [
    'two batches of 1024 stretched posts',
    5000,
    { batches: 2, transforms: 1024, scaleStep: 2e-4, shared: true },
  ],
  [
    'two batches of open stretched posts',
    5000,
    { batches: 2, transforms: 1024, scaleStep: 2e-4, shared: true, open: 'every' },
  ],
  [
    '32 batches of 32 transforms',
    5000,
    { batches: 32, transforms: 32, scaleStep: 2e-4, open: 'every' },
  ],
  [
    '32 batches of 33 transforms',
    5000,
    { batches: 32, transforms: 33, scaleStep: 2e-4, open: 'every' },
  ],
  [
    'open and closed batches',
    5000,
    { batches: 4, transforms: 32, scaleStep: 2e-4, open: 'alternate' },
  ],
  [
    '96-sided open batches',
    5000,
    { batches: 4, transforms: 32, scaleStep: 2e-4, open: 'every', segments: 96 },
  ],
  [
    'strongly stretched batches',
    5000,
    { batches: 32, transforms: 32, scaleStep: 0.02, open: 'every' },
  ],
])('2048 instances compile within budget: %s', async (_, limitMs, options) => {
  const code = posts(options)
  const start = performance.now()
  const build = await compileAuto(code)
  expect(performance.now() - start).toBeLessThan(limitMs * CI_TIME_SCALE)
  expect(build.manifest.lods?.lod2).toEqual(REUSE_LOD1)
})

// Few enough triangles that every instance reaches the per-instance opening check.
test.each([
  ['turned', {}],
  ['turned and stretched', { scaleStep: 0.001 }],
] as [string, Posts][])(
  '2048 %s 24-sided posts keep the authored mesh within budget',
  async (_, options) => {
    const code = posts({ segments: 24, rows: 1, ...options })
    const start = performance.now()
    const build = await compileAuto(code)
    expect(performance.now() - start).toBeLessThan(5000 * CI_TIME_SCALE)
    expect(build.manifest.lods?.lod1).toEqual({ kind: 'reuse', level: 0 })
  },
)

test.each([
  [1, 5000],
  [2, 8000],
])(
  '48 overlapping cylinders x %d compile within budget and replay to the same far tier',
  async (instances, limitMs) => {
    const code = `export function build({ THREE: T, lib }) {
    const g = lib.BufferGeometryUtils.mergeGeometries(Array.from({ length: 48 }, (_, i) => {
      const r = 0.2 + i * 0.003
      return new T.CylinderGeometry(r, r, 1, 32, 1).translate(i * 0.006, 0, 0).toNonIndexed()
    }))
    const m = new T.MeshStandardMaterial()
    if (${instances} === 1) return new T.Mesh(g, m)
    const mesh = new T.InstancedMesh(g, m, 2)
    mesh.setMatrixAt(1, new T.Matrix4().makeScale(1.05, 1, 1).setPosition(1, 0, 0))
    return mesh
  }`
    const start = performance.now()
    const build = await compileAuto(code)
    expect(performance.now() - start).toBeLessThan(limitMs * CI_TIME_SCALE)
    expect(build.manifest.lods?.lod1).toEqual({ kind: 'reuse', level: 0 })
    expect((await replayLods(build)).lod2).toEqual(build.manifest.lods!.lod2)
  },
  15_000 * CI_TIME_SCALE,
)

// 152 segments fit the operation budget, 160 do not; both must land on the same side every time.
test.each([
  [152, { kind: 'mesh', cost: { storedTriangles: 12 } }],
  [160, REUSE_LOD1],
])(
  'a %d-segment sphere always gets the same tiers',
  async (segments, lod2) => {
    const code = `export function build({ THREE: T }) {
    return new T.Mesh(new T.SphereGeometry(1, ${segments}, 96), new T.MeshStandardMaterial())
  }`
    const { lods } = (await compileAuto(code)).manifest
    expect(lods?.lod2).toMatchObject(lod2)
    expect((await compileAuto(code)).manifest.lods).toEqual(lods!)
  },
  25_000,
)

const merged = (...parts: BufferGeometry[]) => new Mesh(mergeGeometries(parts))

// 4096 components is the most the check compares; past that it must refuse even a faithful copy.
test.each([63, 511, 4094, 4095])(
  'a rotated tab lost beside a pin is noticed among %d components',
  (extra) => {
    const rest = Array.from({ length: extra }, (_, i) =>
      new BoxGeometry(0.004, 0.004, 0.002).translate(
        0.02 + (i % 64) * 0.011,
        0.02 + Math.floor(i / 64) * 0.011,
        0,
      ),
    )
    for (const d of [0.004, 0.0022]) {
      const tab = new BoxGeometry(0.004, 0.004, 0.002).rotateZ(Math.PI / 4)
      const pin = new BoxGeometry(0.0009, 0.0009, 0.0019).translate(d, d, 0)
      const all = [tab, pin, ...rest]
      expect(preservesMeshOpenings(merged(...all), merged(pin, ...rest))).toBe(false)
      expect(preservesMeshOpenings(merged(...all), merged(...all))).toBe(extra <= 4094)
    }
  },
)

test('an L-bracket lost around a pin in its hollow is noticed', () => {
  const s = new Shape()
  s.moveTo(0, 0)
  s.lineTo(0.01, 0)
  s.lineTo(0.01, 0.002)
  s.lineTo(0.002, 0.002)
  s.lineTo(0.002, 0.01)
  s.lineTo(0, 0.01)
  s.closePath()
  const bracket = new ExtrudeGeometry(s, { depth: 0.002, bevelEnabled: false }).toNonIndexed()
  const pin = new BoxGeometry(0.001, 0.001, 0.002).translate(0.006, 0.006, 0.001).toNonIndexed()
  const other = new BoxGeometry(0.004, 0.004, 0.002).translate(0.03, 0, 0).toNonIndexed()
  expect(preservesMeshOpenings(merged(bracket, pin, other), merged(pin, other))).toBe(false)
  expect(preservesMeshOpenings(merged(bracket, pin, other), merged(bracket, pin, other))).toBe(true)
})
