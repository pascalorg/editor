/**
 * The real ground round a lot: a coarse elevation grid far past the property lines, relative to
 * the same datum as the lot's own heightfield, so the landscape on the horizon is the one that is
 * there. Where part of that ground is the sea, it also says which way the coast faces.
 */
import type { SiteNode, SiteSurroundDem, SiteWater } from '@pascal-app/core'
import { getParcelProvider, type ParcelProvider } from './parcel-provider'
import {
  centroidOf,
  type ElevationResponse,
  fillHolesFromNeighbors,
  localMetresToLngLat,
  METRES_PER_FOOT,
  type Pt,
} from './terrain'

/** 121 points over ±900 m: under the elevation service's 256-point cap. */
const SIDE = 11
const HALF_SPAN_M = 900
/** The lot is waiting on this read, and the ground it is dropped on does not need it. */
const DEADLINE_MS = 6000
const MIN_READ_FRACTION = 0.6
/** Ground this even shows no more than a flat horizon does. */
const MIN_RELIEF_M = 1.5
const SEA_AT_MOST_M = 0.9
const LAND_AT_LEAST_M = 4

/** Reads the ground round the lot; `null` when it cannot be read or has no relief to show. */
export async function sampleSurroundDem(
  ring: readonly Pt[],
  originLngLat: readonly [number, number],
  datumM: number,
  options: { provider?: ParcelProvider; deadlineMs?: number } = {},
): Promise<SiteSurroundDem | null> {
  const provider = options.provider ?? getParcelProvider()
  if (ring.length < 3 || !Number.isFinite(datumM) || !provider) return null
  const [cx, cz] = centroidOf(ring)
  const spacingM = (HALF_SPAN_M * 2) / (SIDE - 1)
  const origin: [number, number] = [
    Math.round((cx - HALF_SPAN_M) * 10) / 10,
    Math.round((cz - HALF_SPAN_M) * 10) / 10,
  ]
  const points = Array.from({ length: SIDE * SIDE }, (_, i) =>
    localMetresToLngLat(
      [origin[0] + (i % SIDE) * spacingM, origin[1] + Math.floor(i / SIDE) * spacingM],
      originLngLat,
    ),
  )
  let body: ElevationResponse
  try {
    body = (await provider('elevation', {
      points,
      deadlineMs: Math.min(options.deadlineMs ?? DEADLINE_MS, DEADLINE_MS),
      fastOnly: true,
    })) as ElevationResponse
  } catch {
    return null
  }
  if (!body.ok || !Array.isArray(body.results) || body.results.length !== points.length) return null
  const readFt = body.results.map(({ elevation }) =>
    typeof elevation === 'number' && Number.isFinite(elevation) ? elevation : null,
  )
  const valid = readFt.filter((e): e is number => e !== null)
  if (valid.length < points.length * MIN_READ_FRACTION) return null
  if ((Math.max(...valid) - Math.min(...valid)) * METRES_PER_FOOT < MIN_RELIEF_M) return null
  const heights = fillHolesFromNeighbors({ n: SIDE }, readFt, 0).map(
    (ft) => Math.round((ft * METRES_PER_FOOT - datumM) * 100) / 100,
  )
  return { origin, spacingM, cols: SIDE, rows: SIDE, heights }
}

/**
 * The sea in a surround read over `datumM`, facing from its land to its water at sea level;
 * `undefined` where too little of the ground is sea, or too little of it land, to call it a coast.
 */
export function coastOfSurroundDem(dem: SiteSurroundDem, datumM: number): SiteWater | undefined {
  const sea = { x: 0, z: 0, n: 0 }
  const land = { x: 0, z: 0, n: 0 }
  dem.heights.forEach((height, i) => {
    const elevationM = height + datumM
    const side = elevationM <= SEA_AT_MOST_M ? sea : elevationM > LAND_AT_LEAST_M ? land : null
    if (!side) return
    side.x += (i % dem.cols) * dem.spacingM
    side.z += Math.floor(i / dem.cols) * dem.spacingM
    side.n += 1
  })
  if (sea.n < dem.heights.length * 0.14 || land.n < dem.heights.length * 0.18) return undefined
  const dx = sea.x / sea.n - land.x / land.n
  const dz = sea.z / sea.n - land.z / land.n
  if (Math.hypot(dx, dz) <= 40) return undefined
  const degrees = (Math.atan2(dx, -dz) * 180) / Math.PI
  return {
    levelM: Math.round(-datumM * 10) / 10,
    extent: 'coast',
    azimuthDeg: Math.round(((degrees + 360) % 360) * 10) / 10,
  }
}

/**
 * What a new read of the ground round the lot changes on the site. The last lot's elevations go,
 * and so does a coast that was only ever read from them; water someone set stays.
 */
export function surroundPatch(
  site: Pick<SiteNode, 'environment' | 'water' | 'metadata'> | null,
  dem: SiteSurroundDem | null,
  datumM: number | undefined,
): Pick<Partial<SiteNode>, 'environment' | 'water'> {
  const { surroundDem: lastDem, ...environment } = site?.environment ?? {}
  const patch: Pick<Partial<SiteNode>, 'environment' | 'water'> = {}
  if (dem) patch.environment = { ...environment, surround: 'real-dem', surroundDem: dem }
  else if (lastDem) {
    if (environment.surround === 'real-dem') delete environment.surround
    patch.environment = Object.keys(environment).length > 0 ? environment : undefined
  }
  const coast = dem && datumM !== undefined ? coastOfSurroundDem(dem, datumM) : undefined
  const lastSample = (site?.metadata as { terrainSample?: { datumFt?: number } } | undefined)
    ?.terrainSample
  const lastCoast =
    lastDem && lastSample?.datumFt !== undefined
      ? coastOfSurroundDem(lastDem, lastSample.datumFt * METRES_PER_FOOT)
      : undefined
  if (site?.water ? lastCoast && sameCoast(site.water, lastCoast) : coast) patch.water = coast
  return patch
}

function sameCoast(water: SiteWater, coast: SiteWater): boolean {
  const keys = Object.keys(coast) as (keyof SiteWater)[]
  return Object.keys(water).length === keys.length && keys.every((key) => water[key] === coast[key])
}
