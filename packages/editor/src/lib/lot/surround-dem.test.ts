import { beforeEach, describe, expect, test } from 'bun:test'
import { type AnyNodeId, SiteNode, useScene } from '@pascal-app/core'
import { dropInLot } from './drop-in'
import type { ParcelProvider } from './parcel-provider'
import { coastOfSurroundDem, sampleSurroundDem } from './surround-dem'
import { METRES_PER_FOOT, type Pt } from './terrain'

type RafFn = (callback: (time: number) => void) => number
;(globalThis as { requestAnimationFrame?: RafFn }).requestAnimationFrame ??= (callback) => {
  callback(0)
  return 0
}
;(globalThis as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame ??= () => {}

const LOT: Pt[] = [
  [-20, -15],
  [20, -15],
  [20, 15],
  [-20, 15],
]
const ORIGIN: [number, number] = [-122.5, 37.8]

/** The elevation, in metres, `x` metres east of the lot: a hill in the west that ends in the sea. */
const COAST = (x: number) => (x > 300 ? 0 : 20 - x * 0.066)
const INLAND = (x: number) => 200 + x * 0.05
const FLAT = () => 12

function provider(ground: (x: number) => number, asked: Record<string, unknown>[] = []) {
  const answer: ParcelProvider = async (endpoint, request) => {
    if (endpoint === 'resolve')
      return {
        ok: true,
        apn: '1',
        county: 'Marin',
        state: 'CA',
        zip: '94129',
        zoning: '',
        lotAreaSqFt: 12917,
        originLngLat: ORIGIN,
        geocodedBy: 'test',
        notes: [],
        polygonM: LOT,
        address: null,
      }
    if (endpoint !== 'elevation') return { ok: false, reason: 'not faked' }
    asked.push(request)
    const metresPerDegree = 364000 * Math.cos((ORIGIN[1] * Math.PI) / 180) * METRES_PER_FOOT
    const points = request.points as { lat: number; lng: number }[]
    return {
      ok: true,
      results: points.map(({ lng }) => ({
        elevation: ground((lng - ORIGIN[0]) * metresPerDegree) / METRES_PER_FOOT,
      })),
    }
  }
  return answer
}

describe('sampleSurroundDem', () => {
  test('reads the ground past the lot, relative to the lot’s own datum', async () => {
    const asked: Record<string, unknown>[] = []
    const dem = await sampleSurroundDem(LOT, ORIGIN, 200, { provider: provider(INLAND, asked) })
    expect(dem).toMatchObject({ origin: [-900, -900], spacingM: 180, cols: 11, rows: 11 })
    expect(dem!.heights[0]).toBeCloseTo(-45, 1)
    expect(dem!.heights[5]).toBeCloseTo(0, 1)
    expect(dem!.heights[10]).toBeCloseTo(45, 1)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ deadlineMs: 6000, fastOnly: true })
    expect(coastOfSurroundDem(dem!, 200)).toBeUndefined()
  })

  test('answers nothing for level ground, a failed read or one mostly without readings', async () => {
    expect(await sampleSurroundDem(LOT, ORIGIN, 12, { provider: provider(FLAT) })).toBeNull()
    const down: ParcelProvider = async () => {
      throw new Error('offline')
    }
    expect(await sampleSurroundDem(LOT, ORIGIN, 12, { provider: down })).toBeNull()
    const sparse = provider((x) => (Math.abs(x) < 400 ? INLAND(x) : Number.NaN))
    expect(await sampleSurroundDem(LOT, ORIGIN, 200, { provider: sparse })).toBeNull()
  })
})

describe('dropInLot', () => {
  beforeEach(() => {
    useScene.setState({ nodes: {}, rootNodeIds: [], dirtyNodes: new Set() } as never)
  })

  const drop = async (ground: (x: number) => number) => {
    const result = await dropInLot({ address: '1 Cliff Rd' }, { provider: provider(ground) })
    expect(result.ok).toBe(true)
    return useScene.getState().nodes[result.siteId as AnyNodeId] as SiteNode
  }

  test('a coastal lot gets its real horizon and a sea at sea level on the side it lies', async () => {
    const site = await drop(COAST)
    expect(site.environment?.surround).toBe('real-dem')
    expect(site.environment?.surroundDem?.heights).toHaveLength(121)
    expect(site.water).toEqual({ levelM: -20, extent: 'coast', azimuthDeg: 90 })
    expect(SiteNode.safeParse(site).success).toBe(true)
  })

  test('the next lot drops the horizon and the sea the last one was read with', async () => {
    await drop(COAST)
    const inland = await drop(INLAND)
    expect(inland.environment?.surroundDem?.heights[5]).toBeCloseTo(0, 1)
    expect(inland.water).toBeUndefined()

    const flat = await drop(FLAT)
    expect(flat.environment).toBeUndefined()
    expect(flat.water).toBeUndefined()
  })

  test('water and a climate someone chose outlive a new lot', async () => {
    const first = await drop(COAST)
    const water = { levelM: -3, extent: 'lake' as const }
    useScene.getState().updateNode(first.id, {
      water,
      environment: { ...first.environment, biome: 'alpine' },
    } as Partial<SiteNode>)
    const next = await drop(FLAT)
    expect(next.water).toEqual(water)
    expect(next.environment).toEqual({ biome: 'alpine' })
  })
})
