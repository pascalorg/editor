import { roomWallStation } from '@pascal-app/core'
import { Box3, MathUtils, Vector3 } from 'three'
import { type DocumentRoomWall, documentWallWorldBox, RoomBoundsGrid } from './document-walls'
import { roomSurfaces } from './lamp-flux'
import { pointInPolygon, polygonArea } from './polygon'

/**
 * Daylight between spaces that are open to each other but drawn as separate rooms: the storeys of a
 * nave or an atrium, a hall under a gallery, a colonnade. Each space is an integrating sphere, and
 * an opening passes on the light that falls on it, both ways, so none is made or lost.
 *
 * Lamps that hang in the open part of such a volume light the storeys above and below their own too
 * (`lamp-shafts.ts`), and a wall or an organ that rises through it changes from the light of one
 * storey to that of the next over several metres (`storey-blends.ts`).
 */

type Ring = [number, number][]

/** Mean reflectance of what a room is made of, for the light between its surfaces. */
export const DAYLIGHT_RHO = 0.5
/** Where a cover is looked for above a storey's floor: over a plinth, under any ceiling. */
export const COVER_START = 1.2
/** Doorless openings start to join two spaces at the first width in m, and do from the second. */
const JOINING_WIDTH = [1.5, 2.5] as const
/** A column this close to a room's outline may miss the edge of a slab that ends at the wall face. */
const EDGE = 0.2
export const COARSE = 6
const FINE = 32
export const FINE_CELL = 0.5
const cells = (length: number, size: number) =>
  MathUtils.clamp(Math.ceil(length / size), COARSE, FINE)
/** Openings under this area are gaps between two slabs. */
const MIN_AREA = 0.2

export type DaylightRoom = {
  zone: { id: string; group?: string; polygon: Ring; holes?: Ring[] }
  bounds: Box3
  levelIndex: number
  enclosed: boolean
  area: number
  centroid: Vector3
  ceilingY: number
  surfaces: number
}

export type DaylightLinks = {
  /** Openings between two rooms, in m². */
  between: { a: number; b: number; area: number }[]
  /** Per room: its opening to the open sky through a roofless storey above, in m². */
  sky: Map<number, number>
  /** Per room: height of the storey floor its void passes, where its own walls end. */
  top: Map<number, number>
  /** What lies over each room, column by column. */
  overhead: Map<number, Overhead>
}

type SideOpening = {
  a: number
  b: number
  center: Vector3
  normal: Vector3
  width: number
  height: number
  doorId?: string
}

type Cover = {
  /** Changes with its shape and place. */
  revision: unknown
  /** Drawn with holes, which a coarse look could miss. */
  pierced: boolean
  /** Whether it crosses the column at x, z between two heights. */
  crosses(x: number, z: number, from: number, to: number): boolean
}

type Building = {
  levels: readonly { y: number; building: number }[]
  rooms: readonly DaylightRoom[]
  openings: readonly SideOpening[]
  documentWalls?: DocumentRoomWall[]
  /** The covers over a room, up to a height. */
  covers(room: DaylightRoom, to: number): Cover[]
  /** What the last build measured, and what this one leaves to the next. */
  previous?: ReadonlyMap<string, StoreyVoid>
  measured: Map<string, StoreyVoid>
}

/** A room's openings upwards, by the id of the room above. */
export type StoreyVoid = {
  key: string
  above: Map<string, number>
  sky: number
  overhead: Overhead
}

/** The columns of a room on an nx × nz grid: the id of the room each is open to above, or null. */
export type Overhead = {
  box: [number, number, number, number]
  nx: number
  nz: number
  columns: Map<number, string | null>
}

export const columnAt = ({ box: [x0, x1, z0, z1], nx, nz }: Overhead, x: number, z: number) =>
  [Math.floor(((x - x0) / (x1 - x0)) * nx), Math.floor(((z - z0) / (z1 - z0)) * nz)] as const

const inZone = ({ polygon, holes }: DaylightRoom['zone'], x: number, z: number) =>
  pointInPolygon(x, z, polygon) && !holes?.some((hole) => pointInPolygon(x, z, hole))

function nearOutline({ polygon, holes = [] }: DaylightRoom['zone'], x: number, z: number) {
  for (const ring of [polygon, ...holes])
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, az] = ring[j]!
      const dx = ring[i]![0] - ax
      const dz = ring[i]![1] - az
      const along = ((x - ax) * dx + (z - az) * dz) / Math.max(dx * dx + dz * dz, 1e-9)
      const t = MathUtils.clamp(along, 0, 1)
      if (Math.hypot(ax + dx * t - x, az + dz * t - z) < EDGE) return true
    }
  return false
}

/** The middles of an nx × nz grid over a zone's bounds that lie in it, clear of its outline. */
export function columnsOf(
  zone: DaylightRoom['zone'],
  [x0, x1, z0, z1]: [number, number, number, number],
  nx: number,
  nz: number,
) {
  const columns: [number, number][] = []
  for (let j = 0; j < nz; j++)
    for (let i = 0; i < nx; i++) {
      const x = MathUtils.lerp(x0, x1, (i + 0.5) / nx)
      const z = MathUtils.lerp(z0, z1, (j + 0.5) / nz)
      if (inZone(zone, x, z) && !nearOutline(zone, x, z)) columns.push([x, z])
    }
  return columns
}

/** Finds what the spaces of a building pass their daylight through. */
export function* daylightLinks(building: Building): Generator<void, DaylightLinks> {
  const { levels, rooms, openings } = building
  const links: DaylightLinks = {
    between: [],
    sky: new Map(),
    top: new Map(),
    overhead: new Map(),
  }
  const byLevel = new Map<number, number[]>()
  rooms.forEach((room, index) => {
    const list = byLevel.get(room.levelIndex)
    if (list) list.push(index)
    else byLevel.set(room.levelIndex, [index])
  })
  // Where rooms overlap the smallest one wins, as in the room map.
  const extent = rooms.map(({ zone }) => Math.abs(polygonArea(zone.polygon)))
  for (const list of byLevel.values()) list.sort((a, b) => extent[a]! - extent[b]!)

  const join = (a: number, { above, sky, overhead }: StoreyVoid) => {
    if (above.size) links.overhead.set(a, overhead)
    for (const [id, area] of above) {
      if (area < MIN_AREA) continue
      const b = indexOf.get(id)!
      links.between.push({ a, b, area })
      links.top.set(a, Math.min(links.top.get(a) ?? Infinity, levels[rooms[b]!.levelIndex]!.y))
    }
    if (sky >= MIN_AREA) links.sky.set(a, sky)
  }
  const indexOf = new Map(rooms.map(({ zone }, i) => [zone.id, i]))
  for (const [index, room] of rooms.entries()) {
    yield
    if (!room.enclosed) continue
    const floor = levels[room.levelIndex]!
    const storeys = [...byLevel.keys()]
      .filter((l) => levels[l]!.building === floor.building && levels[l]!.y > floor.y + COVER_START)
      .sort((a, b) => levels[a]!.y - levels[b]!.y)
    if (!storeys.length) continue
    const xs = room.zone.polygon.map(([x]) => x)
    const zs = room.zone.polygon.map(([, z]) => z)
    const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)]
    // The zones that may lie over the room, storey by storey until one does everywhere.
    const over: number[] = []
    const probes = columnsOf(room.zone, [x0, x1, z0, z1], COARSE, COARSE)
    for (const [k, level] of storeys.entries()) {
      if (k > 1 && levels[level]!.y > room.ceilingY + COVER_START) break
      for (const other of byLevel.get(level)!) {
        const { min, max } = rooms[other]!.bounds
        if (min.x < x1 && max.x > x0 && min.z < z1 && max.z > z0) over.push(other)
      }
      if (probes.every(([x, z]) => over.some((other) => inZone(rooms[other]!.zone, x, z)))) break
    }
    if (!over.length) continue
    const reach = levels[rooms[over.at(-1)!]!.levelIndex]!.y + COVER_START
    // A storey open to the sky is so up to the topmost roof.
    const roofless = over.some((other) => !rooms[other]!.enclosed)
    const overhead = building.covers(room, roofless ? Infinity : reach)
    const key = JSON.stringify([
      floor.y,
      room.zone.polygon,
      room.zone.holes,
      over.map((other) => {
        const { zone, enclosed, levelIndex } = rooms[other]!
        return [zone.id, zone.polygon, zone.holes, enclosed, levels[levelIndex]!.y]
      }),
      overhead.map(({ revision }) => revision),
    ])
    const known = building.previous?.get(room.zone.id)
    if (known?.key === key) {
      building.measured.set(room.zone.id, known)
      join(index, known)
      continue
    }
    // Neighbouring columns mostly meet the same slab: try the last one first.
    let last: Cover | undefined
    const covered = (...column: Parameters<Cover['crosses']>) => {
      if (last?.crosses(...column)) return true
      last = overhead.find((cover) => cover !== last && cover.crosses(...column))
      return !!last
    }
    const open = new Map<number, number>()
    let seen!: Overhead
    let sky = 0
    let columns = 0
    let closed = 0
    const look = function* (count: (length: number) => number) {
      open.clear()
      sky = columns = closed = 0
      const [nx, nz] = [count(x1 - x0), count(z1 - z0)]
      seen = { box: [x0, x1, z0, z1], nx, nz, columns: new Map() }
      const all = columnsOf(room.zone, seen.box, nx, nz)
      for (const [x, z] of all) {
        if (columns++ % FINE === 0) yield
        const above = over.find((other) => inZone(rooms[other]!.zone, x, z))
        const [i, j] = columnAt(seen, x, z)
        seen.columns.set(j * nx + i, null)
        if (above === undefined) continue
        const upper = rooms[above]!
        const from = floor.y + COVER_START
        const to = levels[upper.levelIndex]!.y + COVER_START
        if (nearOutline(upper.zone, x, z) || covered(x, z, from, to)) closed++
        else if (upper.enclosed) {
          open.set(above, (open.get(above) ?? 0) + 1)
          seen.columns.set(j * nx + i, upper.zone.id)
        } else if (!covered(x, z, to, Infinity)) sky++
      }
    }
    yield* look((length) => cells(length, 1))
    if (closed && (open.size || sky || overhead.some(({ pierced }) => pierced)))
      yield* look((length) => cells(length, FINE_CELL))
    const share = room.area / Math.max(columns, 1)
    const found: StoreyVoid = {
      key,
      above: new Map(Array.from(open, ([b, count]) => [rooms[b]!.zone.id, count * share])),
      sky: sky * share,
      overhead: seen,
    }
    building.measured.set(room.zone.id, found)
    join(index, found)
  }

  const walls = new RoomBoundsGrid<DocumentRoomWall>()
  for (const wall of building.documentWalls ?? []) walls.add(wall, documentWallWorldBox(wall))
  for (const opening of openings) {
    const { a, b, doorId, width, height, center } = opening
    if (doorId || b < 0 || !rooms[a]!.enclosed || !rooms[b]!.enclosed) continue
    const floor = center.y - height / 2
    const top = Math.min(floor + height, links.top.get(a) ?? Infinity, links.top.get(b) ?? Infinity)
    const area = MathUtils.smoothstep(width, ...JOINING_WIDTH) * width * (top - floor)
    if (area > 0) links.between.push({ a, b, area: area * openShare(opening, walls) })
    yield
  }
  return links
}

/**
 * The part of a side opening that is clear at eye level. The short rays that find openings start
 * inside a wall about a metre thick, and miss it.
 */
function openShare(
  { center, normal, width, height }: SideOpening,
  walls: RoomBoundsGrid<DocumentRoomWall>,
) {
  const count = Math.max(1, Math.ceil(width / 0.3))
  const point = new Vector3()
  const box = new Box3()
  let clear = 0
  for (let i = 0; i < count; i++) {
    const along = ((i + 0.5) / count - 0.5) * width
    point.set(center.x - normal.z * along, center.y - height / 2 + 1.6, center.z + normal.x * along)
    if (!walls.near(box.set(point, point)).some((wall) => fills(wall, point))) clear++
  }
  return clear / count
}

function fills(wall: DocumentRoomWall, { x, y, z }: Vector3) {
  if (y < wall.bottom || y > Math.max(...wall.top)) return false
  const body = wall.bodySections.find(({ bottom }) => bottom <= y)?.footprints ?? []
  if (!body.some((ring) => pointInPolygon(x, z, ring))) return false
  const local = new Vector3(x, y, z)
  if (wall.toPrototype) local.applyMatrix4(wall.toPrototype)
  const at = roomWallStation(wall, local.x, local.z)
  return !wall.openings.some((o) => at >= o.t0 && at <= o.t1 && y >= o.sill && y <= o.head)
}

/** The spaces of a building: open-plan groups count as the one space they are. */
export class DaylightSpaces {
  /** Per room, the space it is in. */
  readonly of: number[] = []
  /** Per space, in m². */
  readonly surfaces: number[] = []
  readonly area: number[] = []
  private readonly links: { to: number; area: number }[][]
  /** Per space, the area of its openings to others. */
  private readonly open: number[]

  constructor(rooms: readonly DaylightRoom[], links?: DaylightLinks) {
    const spaces = new Map<string, number>()
    rooms.forEach((room, i) => {
      const { zone, area, centroid, ceilingY } = room
      const key = zone.group ?? zone.id
      const space = spaces.get(key) ?? spaces.size
      spaces.set(key, space)
      this.of.push(space)
      // Past the floor of the storey it opens to, the walls are that storey's.
      const top = links?.top.get(i)
      const surfaces =
        top === undefined || top >= ceilingY
          ? room.surfaces
          : roomSurfaces(area, zone.polygon, top - centroid.y)
      this.surfaces[space] = (this.surfaces[space] ?? 0) + surfaces
      this.area[space] = (this.area[space] ?? 0) + area
    })
    this.links = Array.from(spaces, () => [])
    this.open = this.links.map(() => 0)
    const joined = (links?.between ?? [])
      .map(({ a, b, area }) => ({ from: this.of[a]!, to: this.of[b]!, area }))
      .filter(({ from, to }) => from !== to)
    const claimed = this.links.map(() => 0)
    for (const { from, to, area } of joined) {
      claimed[from]! += area
      claimed[to]! += area
    }
    // Openings are part of the surfaces: measured generously, they could exceed them.
    const fit = claimed.map((area, i) => Math.min(1, (0.95 * this.surfaces[i]!) / area))
    for (const { from, to, area } of joined) {
      const held = area * Math.min(fit[from]!, fit[to]!)
      this.links[from]!.push({ to, area: held })
      this.links[to]!.push({ to: from, area: held })
      this.open[from]! += held
      this.open[to]! += held
    }
  }

  /** What `perRoom` adds up to in each space. */
  pool(perRoom: readonly number[]) {
    const pooled: number[] = this.surfaces.map(() => 0)
    perRoom.forEach((value, i) => {
      pooled[this.of[i]!]! += value
    })
    return pooled
  }

  /**
   * Flux per space once the openings have shared it out: what would have to come through windows of
   * its own to light it as much. A space that opens to no other keeps exactly its own.
   *
   *   [S·(1 − ρ) + ρ·ΣA]·E = Φ + Σ A·E′
   *
   * over its surfaces S, of which its openings A reflect nothing and let in what falls on them from
   * the other side. Each row outweighs its links, so this settles and never exceeds its sources.
   */
  share(flux: readonly number[]) {
    if (!this.open.some((area) => area > 0) || !flux.some((value) => value > 0)) return [...flux]
    const E = flux.map(() => 0)
    for (let pass = 0; pass < 200; pass++) {
      let change = 0
      let peak = 0
      for (let i = 0; i < E.length; i++) {
        let entering = flux[i]!
        for (const { to, area } of this.links[i]!) entering += area * E[to]!
        const next =
          entering / (this.surfaces[i]! * (1 - DAYLIGHT_RHO) + DAYLIGHT_RHO * this.open[i]!)
        change = Math.max(change, Math.abs(next - E[i]!))
        peak = Math.max(peak, next)
        E[i] = next
      }
      if (change <= peak * 1e-6) break
    }
    return flux.map((own, i) =>
      this.open[i]! > 0 ? E[i]! * this.surfaces[i]! * (1 - DAYLIGHT_RHO) : own,
    )
  }
}
