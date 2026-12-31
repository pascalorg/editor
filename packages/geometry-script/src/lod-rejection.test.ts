import { expect, test } from 'bun:test'
import { compileGeometryScript } from './index'

const base = `export function build({ THREE: T }) {
  const m = new T.MeshStandardMaterial(); m.name = 'slot_stone'
  return new T.Mesh(new T.BoxGeometry(1, 1, 1, 12, 12, 12), m)
}`
const proxy = (segments: string, slot = 'stone', extra = '') => `${base}
export function buildLod({ THREE: T, level }) {
  const m = new T.MeshStandardMaterial(); m.name = 'slot_${slot}'
  const g = new T.BoxGeometry(1, 1, 1, ${segments}); ${extra}
  return new T.Mesh(g, m)
}`
const compile = async (code: string) => {
  const result = await compileGeometryScript({ code, lodPolicy: 'preserve_thin' })
  return {
    ...result,
    rejected: result.diagnostics!.filter(({ code }) => code === 'lod_proxy_rejected'),
  }
}

test('proxies over their triangle caps name the tier, the count and the cap', async () => {
  const { rejected, manifest } = await compile(proxy('8, 8, 8'))
  expect(manifest.triangles).toBe(1728)
  expect(rejected).toMatchObject([
    { tier: 1, triangles: { measured: 768, limit: 604 } },
    { tier: 2, triangles: { measured: 768, limit: 48 } },
  ])
  expect(rejected[1]!.message).toContain(
    'buildLod(2) was not kept: it has 768 triangles, over the 48',
  )
  expect(manifest.lods!.lod2.kind).toBe('reuse')
})

test('a light proxy over the byte cap is told by the encoder, automatic tiers on or off', async () => {
  // 12 triangles, but thousands of vertices no triangle draws.
  const heavy = proxy('1, 1, 1', 'stone').replace(
    'return new T.Mesh(g, m)',
    `const n = 20000, h = new T.BufferGeometry()
  for (const [name, size] of [['position', 3], ['normal', 3], ['uv', 2]]) {
    const a = new Float32Array(n * size); a.set(g.getAttribute(name).array)
    h.setAttribute(name, new T.BufferAttribute(a, size))
  }
  h.setIndex(g.index)
  return new T.Mesh(h, m)`,
  )
  for (const lodPolicy of ['preserve_thin', 'auto'] as const) {
    const { diagnostics } = await compileGeometryScript({ code: heavy, lodPolicy })
    const rejected = diagnostics!.filter((d) => d.code === 'lod_proxy_rejected')
    expect(rejected).toHaveLength(2)
    for (const d of rejected) {
      if (d.code !== 'lod_proxy_rejected') throw new Error('unreachable')
      expect(d.bytes!.measured).toBeGreaterThan(d.bytes!.limit)
      expect(d.message).toContain(`${d.bytes!.measured} bytes, over the ${d.bytes!.limit} allowed`)
    }
  }
})

test('other rejections give their reason; kept tiers and no answer say nothing', async () => {
  const reason = async (code: string) => (await compile(code)).rejected.map((d) => d.message)
  for (const message of await reason(proxy('1, 1, 1', 'marble')))
    expect(message).toContain('no slot named "marble"')
  expect((await reason(proxy('1, 1, 1', 'stone', 'g.translate(3, 0, 0)')))[0]).toContain('bounds')
  expect(
    (await reason(`${base}\nexport function buildLod() { throw new Error('boom') }`))[0],
  ).toContain('boom')
  expect(await reason(proxy('1, 1, 1'))).toEqual([])
  expect(await reason(`${base}\nexport function buildLod() { return null }`)).toEqual([])
})
