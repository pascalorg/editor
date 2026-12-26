import type { Vec3 } from '../procedural-items/recipe'
import type { Frame } from '../procedural-items/spatial'
import { surfaceHostOf } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'
import {
  evaluateSurface,
  noNode,
  openingHostCoordinates,
  openingHostFeatures,
  roofSurfaceFeatureAt,
  type SurfaceGet,
  surfaceCoordinates,
  surfaceFeatures,
} from './surface-charts'
import { surfaceBoundary, surfacePlanContains } from './surface-placement'

/** What a surface can take: a closed list, which a host answers for and a kind asks for. */
export type SurfaceTakes = 'load' | 'fixing' | 'passage' | 'light' | 'runoff' | 'exhaust'

/** `slope` is a roof plane whatever its pitch: a flat roof's top is one. */
export type SurfaceFacing = 'up' | 'side' | 'down' | 'slope'

/** What a host says of one of its surfaces. */
export type SurfaceOffer = {
  dim: 'surface' | 'curve'
  facing?: SurfaceFacing
  takes: readonly SurfaceTakes[]
  /** What lands becomes a child of the host; false: it keeps its owner (a floor). */
  carries: boolean
}

export type Surface = SurfaceOffer & {
  id: string
  /** Endless: the ground of a storey or a site, which nothing is bound to. */
  endless: boolean
  frame: (u: number, v: number) => Frame
  at: (point: Vec3) => { u: number; v: number; offset: number }
  boundary: () => { u: number; v: number }[]
  /** Whether a host-local point is over it, seen from above. */
  over: (point: Vec3) => boolean
}

/** The bare ground of a storey or a site. */
export const GROUND: SurfaceOffer = {
  dim: 'surface',
  facing: 'up',
  takes: ['load'],
  carries: false,
}

/** A surface its host says nothing of: what faces up bears a load, anything else a fixing. */
function offerByNormal(normalY: number): SurfaceOffer {
  const facing = Math.abs(normalY) < 0.1 ? 'side' : normalY < -0.9 ? 'down' : 'up'
  return {
    dim: 'surface',
    facing,
    takes: facing === 'up' ? ['load'] : ['fixing'],
    carries: true,
  }
}

/** What a kind asks of a surface to go on it; `dim` is a plane unless it says so. */
export type SurfaceNeed = {
  takes: SurfaceTakes
  facing?: SurfaceFacing
  dim?: SurfaceOffer['dim']
  carries?: boolean
}

export const surfaceMeets = (offer: SurfaceOffer, needs: readonly SurfaceNeed[]): boolean =>
  needs.some(
    (need) =>
      offer.takes.includes(need.takes) &&
      offer.dim === (need.dim ?? 'surface') &&
      (need.facing === undefined || need.facing === offer.facing) &&
      (need.carries === undefined || need.carries === offer.carries),
  )

/** It makes a hole in what it goes on. */
export const opensHost = (needs: readonly SurfaceNeed[]) =>
  needs.some(({ takes }) => takes === 'passage' || takes === 'light')

/** It is written on the host's own chart, not bound to its surface: any hole but one in a slope. */
export const cutsHost = (needs: readonly SurfaceNeed[]) =>
  opensHost(needs) && needs.some(({ facing }) => facing !== 'slope')

/** It is gone through, so its foot is on the floor: it slides along its host, never up. */
export const standsInHost = (needs: readonly SurfaceNeed[]) =>
  needs.some(({ takes }) => takes === 'passage')

/** Whether what asks for this stands on the bare ground too. */
export const standsOnGround = (needs: readonly SurfaceNeed[]): boolean =>
  surfaceMeets(GROUND, needs)

/** A surface by its id; the endless ground of a host that has no other. */
export function surfaceOf(
  host: AnyNode,
  id: string | undefined,
  get: SurfaceGet = noNode,
): Surface | undefined {
  return surfacesOf(host, get).find((surface) => surface.id === id || surface.endless)
}

/** The surface of a host that a host-local point is nearest to. */
export function surfaceNear(
  host: AnyNode,
  point: Vec3,
  get: SurfaceGet = noNode,
  accepts: (surface: Surface) => boolean = () => true,
): Surface | undefined {
  const over = roofSurfaceFeatureAt(host, point)
  let nearest: Surface | undefined
  let reach = Number.POSITIVE_INFINITY
  for (const surface of surfacesOf(host, get)) {
    if (!accepts(surface)) continue
    if (over && surface.id === over) return surface
    const away = Math.abs(surface.at(point).offset)
    if (away >= reach) continue
    nearest = surface
    reach = away
  }
  return nearest
}

/** Every surface a host has, with what each can take. */
export function surfacesOf(host: AnyNode, get: SurfaceGet = noNode): Surface[] {
  const declared = surfaceHostOf(host)
  const features = surfaceFeatures(host, get)
  const openings = openingHostFeatures(host).filter((id) => !features.includes(id))
  const charted = features.map(
    (id): Surface => ({
      id,
      ...(declared?.offers?.(host, id) ??
        offerByNormal(evaluateSurface(host, id, 0, 0, get).axes[1][1])),
      endless: false,
      frame: (u, v) => evaluateSurface(host, id, u, v, get),
      at: (point) => surfaceCoordinates(host, id, point, get),
      boundary: () =>
        surfaceBoundary(host, id, get).map((point) => surfaceCoordinates(host, id, point, get)),
      over: (point) => {
        const line = declared?.offers?.(host, id)?.dim === 'curve'
        if (!declared?.featureAt) return line || surfacePlanContains(host, point, get)
        const under = roofSurfaceFeatureAt(host, point)
        return line ? under !== undefined : under === id
      },
    }),
  )
  const opened = openings.map(
    (id): Surface => ({
      id,
      ...(declared?.offers?.(host, id) ?? {
        dim: 'surface',
        facing: 'side',
        takes: ['light'],
        carries: true,
      }),
      endless: false,
      frame: (u, v) => declared!.opening!.evaluate!(host, id, u, v)!,
      at: (point) => {
        const [u, v, offset] = openingHostCoordinates(host, id, point)
        return { u, v, offset }
      },
      boundary: () => [],
      over: () => true,
    }),
  )
  const surfaces = [...charted, ...opened]
  if (surfaces.length || !declared?.ground) return surfaces
  return [
    {
      id: 'ground',
      ...GROUND,
      endless: true,
      frame: (u, v) => ({
        position: [u, 0, v],
        axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
      }),
      at: ([u, offset, v]) => ({ u, v, offset }),
      boundary: () => [],
      over: () => true,
    },
  ]
}
