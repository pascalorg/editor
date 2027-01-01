import { expect, spyOn, test } from 'bun:test'
import { AUTO_LOD_TRIANGLE_THRESHOLD } from './auto-lod'
import { compileGeometryScript } from './compile'
import { compileDeferredLods } from './deferred-lods'

/** A 44 m front carrying rows of turned statues: 432 triangles each, closed, on a plain wall. */
const front = (statues: number, extra = '') => `${extra}
export default function build({ THREE }) {
  const g = new THREE.Group()
  const stone = new THREE.MeshStandardMaterial({ color: 0xc8bda6 })
  stone.name = 'slot_stone'
  const relief = new THREE.MeshStandardMaterial({ color: 0x8d8475 })
  relief.name = 'slot_relief'
  const wall = new THREE.Mesh(new THREE.BoxGeometry(44, 44, 2), stone)
  wall.position.y = 22
  g.add(wall)
  const profile = [[0, 0], [0.42, 0], [0.4, 0.25], [0.3, 0.8], [0.36, 1.5], [0.4, 2], [0.2, 2.3], [0.24, 2.5], [0.2, 2.8], [0, 2.95]]
  const statue = new THREE.LatheGeometry(profile.map((p) => new THREE.Vector2(...p)), 24)
  for (let i = 0; i < ${statues}; i++) {
    const mesh = new THREE.Mesh(statue.clone(), relief)
    mesh.position.set(-20.25 + (i % 28) * 1.5, 2 + Math.floor(i / 28) * 9, 1.4)
    g.add(mesh)
  }
  return g
}`

const PROVISIONAL = { kind: 'reuse', level: 0 } as const
const SLOW = 60_000

const sha256 = (bytes: ArrayBuffer) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

test(
  'a dense front answers its LOD0 alone, and its tiers are made from those bytes afterwards',
  async () => {
    const code = front(40)
    const quick = await compileGeometryScript({ code, lodBudgetMs: 2500, repeatCount: 9 })
    expect(quick.lodDeferred).toBe(true)
    expect(quick.manifest.lods).toMatchObject({ lod1: PROVISIONAL, lod2: PROVISIONAL })
    expect(quick.sidecars).toEqual({})
    // Its tiers are on their way: nobody is told to author one.
    expect(quick.diagnostics?.map((d) => d.code)).not.toContain(
      'heavy_geometry_repeated_without_lod',
    )

    const whole = await compileGeometryScript({ code })
    expect(whole.lodDeferred).toBeUndefined()
    expect(whole.sha256).toBe(quick.sha256)
    expect(whole.manifest.lods?.lod1.kind).toBe('mesh')

    const later = await compileDeferredLods(quick.glb)
    expect(sha256(quick.glb)).toBe(quick.sha256)
    expect(later?.lodDeferred).toBeUndefined()
    const { lod0, lod1, lod2 } = later!.lods
    expect(lod0).toEqual(quick.manifest.lods!.lod0)
    for (const tier of [lod1, lod2]) {
      if (tier.kind !== 'mesh') throw new Error('Expected a mesh tier')
      expect(sha256(later!.sidecars[tier.artifact]!)).toBe(tier.artifact)
    }
    if (lod1.kind === 'mesh')
      expect(lod1.cost.drawnTriangles).toBeLessThanOrEqual(0.35 * lod0.drawnTriangles)
    if (lod2.kind === 'mesh') expect(lod2.cost.drawnTriangles).toBeLessThanOrEqual(48)
  },
  SLOW,
)

test(
  'an object within its budget answers the tiers a compile without one does',
  async () => {
    const code = front(8)
    const [budgeted, whole] = [
      await compileGeometryScript({ code, lodBudgetMs: SLOW }),
      await compileGeometryScript({ code }),
    ]
    expect(whole.manifest.triangles).toBeGreaterThan(AUTO_LOD_TRIANGLE_THRESHOLD)
    expect(budgeted.lodDeferred).toBeUndefined()
    expect(budgeted.manifest).toEqual(whole.manifest)
  },
  SLOW,
)

test(
  "a script's own tier is kept when the automatic ones are deferred",
  async () => {
    const code = front(
      8,
      `export function buildLod({ level, THREE }) {
        if (level !== 1) return null
        const m = new THREE.MeshStandardMaterial()
        m.name = 'slot_stone'
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(44, 44, 2.8), m)
        mesh.position.set(0, 22, 0.4)
        return mesh
      }`,
    )
    const { lodDeferred, manifest, sidecars } = await compileGeometryScript({
      code,
      deferLod: true,
    })
    expect(lodDeferred).toBe(true)
    expect(manifest.lods?.lod1).toMatchObject({ kind: 'mesh', cost: { drawnTriangles: 12 } })
    expect(manifest.lods?.lod2).toEqual({ kind: 'reuse', level: 1 })
    expect(Object.keys(sidecars!)).toHaveLength(1)
  },
  SLOW,
)

test('a deadline that passes between the steps defers what is left', async () => {
  let clock = 0
  const now = spyOn(performance, 'now').mockImplementation(() => {
    clock += 5000
    return clock
  })
  try {
    const { lodDeferred, manifest } = await compileGeometryScript({
      code: front(8),
      lodBudgetMs: 4000,
    })
    expect(lodDeferred).toBe(true)
    expect(manifest.lods).toMatchObject({ lod1: PROVISIONAL, lod2: PROVISIONAL })
  } finally {
    now.mockRestore()
  }
})

test('no automatic tiers asked for, none deferred', async () => {
  for (const pipeline of [{ autoLod: false }, { lodPolicy: 'preserve_thin' as const }]) {
    const { lodDeferred } = await compileGeometryScript({
      code: front(8),
      pipeline: { ...pipeline, lodBudgetMs: 0 },
    })
    expect(lodDeferred).toBeUndefined()
  }
})
