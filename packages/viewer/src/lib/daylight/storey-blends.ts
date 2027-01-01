import { Fn, float, If, int, Loop, mix, positionWorld, smoothstep, vec2, vec3 } from 'three/tsl'
import type { Node } from 'three/webgpu'
import {
  type DaylightLinks,
  type DaylightRoom,
  FINE_CELL,
  type Overhead,
} from './vertical-daylight'

/** Texels per storey a room is open to: [columns, other room, floor between them, reach]. */
const LINK_TEXELS = 1
/** Texels before the columns: [least x, least z, columns per metre in x and z] [nx, nz, 0, 0]. */
const COLUMN_TEXELS = 2
/** Metres from the floor between two storeys at which each has only its own light again, at most. */
const BLEND_REACH = 4
/** A face this far outside the columns of a room, in m, is no longer its own. */
const BLEND_EDGE = [0.6, 0.9] as const
/** A column without its own reading, along the outline of a room. */
const UNSEEN = -1
/** The room map gives a storey up only this far above the floor of the next one, in m. */
export const LEVEL_BIAS = 0.12

type Texel = (index: Node<'int'>) => Node<'vec4'>

/**
 * Where two storeys are open to each other, each lights the other's side of the floor plane they
 * share: half and half at that plane, none of it `BLEND_REACH` away. A room takes this only in the
 * columns that nothing covers, so a slab parts its two storeys to the centimetre.
 */
export class StoreyBlends {
  readonly texels: number
  /** Per room: height of the storey floor its void passes. */
  readonly passed: ReadonlyMap<number, number>
  /** Per room, the storeys it is open to: the lower room of the pair holds the columns. */
  private readonly links = new Map<number, { other: number; lower: number; reach: number }[]>()
  private readonly floors: number[]
  private readonly grids: { lower: number; seen: Overhead; cells: number[] }[] = []

  constructor(
    levels: readonly { y: number }[] = [],
    rooms: readonly DaylightRoom[] = [],
    links?: DaylightLinks,
  ) {
    this.passed = links?.top ?? new Map()
    this.floors = rooms.map(({ levelIndex }) => levels[levelIndex]!.y)
    const indexOf = new Map(rooms.map(({ zone }, i) => [zone.id, i]))
    const joined = new Set(links?.between.map(({ a, b }) => `${a}|${b}`))
    const height = (room: number) =>
      Math.min(rooms[room]!.ceilingY, links!.top.get(room) ?? Infinity) - this.floors[room]!
    const link = (room: number, other: number, lower: number, reach: number) => {
      const list = this.links.get(room)
      if (list) list.push({ other, lower, reach })
      else this.links.set(room, [{ other, lower, reach }])
    }
    for (const [lower, seen] of links?.overhead ?? []) {
      const open = new Set<number>()
      for (const id of seen.columns.values()) {
        const upper = id === null ? undefined : indexOf.get(id)
        if (upper !== undefined && joined.has(`${lower}|${upper}`)) open.add(upper)
      }
      if (!open.size) continue
      for (const upper of open) {
        // Halfway up a storey at most, so what comes from above never meets what comes from below.
        const reach = Math.min(BLEND_REACH, height(lower) / 2, height(upper) / 2)
        if (reach <= 0) continue
        link(lower, upper, lower, reach)
        link(upper, lower, lower, -reach)
      }
      this.grids.push({ lower, seen, cells: columnCells(seen, (id) => indexOf.get(id) ?? -1) })
    }
    this.texels =
      [...this.links.values()].reduce((sum, list) => sum + list.length * LINK_TEXELS, 0) +
      this.grids.reduce((sum, { cells }) => sum + COLUMN_TEXELS + Math.ceil(cells.length / 4), 0)
  }

  /** Writes the table from texel `start`, and hands each room the place of its own links. */
  write(data: Float32Array, start: number, header: (room: number, at: number, n: number) => void) {
    let at = start
    const columns = new Map<number, number>()
    for (const { lower, seen, cells } of this.grids) {
      const [x0, x1, z0, z1] = seen.box
      columns.set(lower, at)
      data.set([x0, z0, seen.nx / (x1 - x0), seen.nz / (z1 - z0), seen.nx, seen.nz], at * 4)
      data.set(cells, (at + COLUMN_TEXELS) * 4)
      at += COLUMN_TEXELS + Math.ceil(cells.length / 4)
    }
    for (const [room, list] of this.links) {
      header(room, at, list.length)
      for (const { other, lower, reach } of list) {
        const upper = reach > 0 ? other : room
        data.set([columns.get(lower)!, other, this.floors[upper]! + LEVEL_BIAS, reach], at * 4)
        at += LINK_TEXELS
      }
    }
  }
}

/** Per column: the room above + 1, 0 under a cover. Along the outline, as open as one beside it. */
function columnCells({ nx, nz, columns }: Overhead, indexOf: (id: string) => number) {
  const own = Array.from({ length: nx * nz }, (_, k) => {
    const id = columns.get(k)
    return id === undefined ? UNSEEN : id === null ? 0 : indexOf(id) + 1
  })
  return own.map((value, k) => {
    if (value !== UNSEEN) return value
    let best = UNSEEN
    for (let j = -1; j <= 1; j++)
      for (let i = -1; i <= 1; i++) {
        const [x, z] = [(k % nx) + i, Math.floor(k / nx) + j]
        if (x >= 0 && z >= 0 && x < nx && z < nz) best = Math.max(best, own[z * nx + x]!)
      }
    return best
  })
}

/** How open the columns at `at` are to room `upper`: 0 all over a covered one, 1 inside the void. */
function columnOpenness(read: Texel, at: Node<'int'>, upper: Node<'int'>, point: Node<'vec2'>) {
  const frame = read(at).toVar()
  const size = read(at.add(1)).xy.toVar()
  const local = point.sub(frame.xy).toVar()
  const span = size.div(frame.zw)
  const outside = local.sub(local.clamp(vec2(0), span)).length()
  const grid = local.mul(frame.zw).clamp(vec2(0.5), size.sub(0.5)).sub(0.5).toVar()
  const base = grid.floor().toVar()
  const part = grid.sub(base).toVar()
  const [open, known] = [float(0).toVar(), float(0).toVar()]
  Loop({ start: int(0), end: int(4), type: 'int', condition: '<' }, ({ i: corner }) => {
    const step = vec2(corner.mod(int(2)).toFloat(), corner.toFloat().mul(0.5).floor()).toVar()
    const cell = base.add(step).min(size.sub(1)).toVar()
    const share = mix(part.oneMinus(), part, step).toVar()
    const index = int(cell.y.mul(size.x).add(cell.x)).toVar()
    const texel = read(at.add(COLUMN_TEXELS).add(index.div(int(4)))) as Node<'vec4'> & {
      element(i: Node<'int'>): Node<'float'>
    }
    const value = texel.element(index.mod(int(4))).toVar()
    const weight = share.x.mul(share.y).toVar()
    If(value.greaterThan(-0.5), () => {
      known.addAssign(weight)
      If(int(value.add(0.5)).equal(upper.add(1)), () => {
        open.addAssign(weight)
      })
    })
  })
  // None of it up to the middle of the last open column: the slab beside a hole stays its own.
  return smoothstep(0.5, 1, open.div(known.max(1e-3))).mul(
    smoothstep(...BLEND_EDGE, outside).oneMinus(),
  )
}

/**
 * [other room, its share of the light] for the surface being shaded, `facing` that way, whose probe
 * found `room`: at the plane where the found room changes, the two shares are equal and nothing shows.
 * `links` is [first link, count] of the room, `level` and `levelOf` are [0, 0, explode offset,
 * flags] of a level (flag 2: shown).
 */
export function storeyBlendNode({
  read,
  room,
  links,
  facing,
  level,
  levelOf,
}: {
  read: Texel
  room: Node<'int'>
  links: Node<'vec4'>
  facing: Node<'vec3'>
  level: Node<'vec4'>
  levelOf: (room: Node<'int'>) => Node<'vec4'>
}): Node<'vec2'> {
  return Fn(() => {
    const found = vec2(-1, 0).toVar()
    // As high as the probe looked, and a column out: a wall may stand on the very edge of a slab.
    const point = positionWorld.add(facing.mul(vec3(FINE_CELL, 0.18, FINE_CELL))).toVar()
    If(room.greaterThanEqual(0), () => {
      If(links.y.greaterThan(0), () => {
        const drawn = point.y.sub(level.z).toVar()
        Loop({ start: int(0), end: int(links.y), type: 'int', condition: '<' }, ({ i }) => {
          const link = read(int(links.x).add(i)).toVar()
          const reach = link.w.abs()
          const rise = smoothstep(reach.negate(), reach, drawn.sub(link.z))
          const share = link.w.greaterThan(0).select(rise, rise.oneMinus()).toVar()
          If(share.greaterThan(found.y), () => {
            const other = int(link.y).toVar()
            const upper = link.w.greaterThan(0).select(other, room)
            share.mulAssign(columnOpenness(read, int(link.x), int(upper), point.xz))
            // Storeys pulled apart, or one of them hidden, are not one volume on screen.
            const beside = levelOf(other).toVar()
            const stacked = beside.z
              .sub(level.z)
              .abs()
              .lessThan(1e-3)
              .and(beside.w.greaterThan(1.5))
            If(stacked.and(share.greaterThan(found.y)), () => {
              found.assign(vec2(link.y, share))
            })
          })
        })
      })
    })
    return found
  })()
}
