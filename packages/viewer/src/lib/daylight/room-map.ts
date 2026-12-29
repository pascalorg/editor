import { DataTexture, NearestFilter, RGFormat, UnsignedByteType, Vector2 } from 'three'
import { Fn, floor, If, int, ivec2, Loop, renderGroup, round, uniform, vec2 } from 'three/tsl'
import { DaylightLut, daylightTable } from './daylight-lut'
import { lookupTexture } from './runtime'

/**
 * Which room a point is in, at any scale: a sparse, tiled room-id map.
 *
 * Every level keeps its own map of 10 cm cells, cut into square tiles. A tile entirely inside one
 * room (or outside every room) is a single value; only tiles a room edge crosses keep their cells,
 * packed into one shared atlas. A level's rooms are grouped into clusters, each with its own tile
 * rect, so open ground between distant rooms costs nothing. Memory then follows the length of the
 * walls, not the site's area, and no texture grows with the number of floors. Tiles are built one
 * at a time, so neither does the build.
 *
 * A point finds its level by height within its own building (a coarse directory lists the
 * buildings near it), so neighbouring buildings with different floor heights, or a 40-storey
 * tower, each keep their floors. Within a building, levels sorted by height stay sorted when they
 * explode apart, so the search runs on live heights.
 *
 * Each building's map is turned to its own walls: its cells run along the direction most of its
 * room edges take, so a house drawn at 40° to the world reads exactly like the same house drawn
 * square. Walls at other angles within a building still cross the cells in steps.
 */

type N = any

export const CELL = 0.1
/** Cells per tile side. */
export const TILE = 16
const TILE_M = CELL * TILE
/**
 * A cell is wall when a wall's footprint reaches this close to its centre (on each axis): thin
 * walls still mark an unbroken line of cells, and a wall cell ends at most ~10 cm past the face.
 */
const WALL_REACH = CELL / 4
/** Margin around a room: the 2-cell dilation plus polygon slop. */
const APRON = 0.35
/** Cells built around a tile so its 2-pass dilation and its edges' neighbours are exact. */
const MARGIN = 3
/** Rooms of a level closer than this (in tiles) share a cluster. */
const CLUSTER_GAP = 2
const LEVEL_W = 256
/** Directory cells, at most (they grow coarser on vast sites). */
const MAX_DIR_CELLS = 65536
/** Room ids are stored as two bytes (id + 1). */
export const MAX_ROOMS = 65535
/** WebGPU guarantees 8192 texels a side; the renderer asks for no more. */
export const DEFAULT_TEXTURE_LIMIT = 8192

export type MapLevel = {
  /** World Y of the level's floor, assembled (not exploded). */
  y: number
  /** Index of the level's building; levels of one building stack. */
  building: number
}

export type MapRoom = {
  level: number
  /** Covered volumes continue across intermediate storeys until their measured ceiling. */
  ceilingY?: number
  /** Its ceiling at its highest, where a volume that continues comes to its end. */
  crownY?: number
  /** World XZ. */
  polygon: [number, number][]
  holes?: [number, number][][]
}

/** A level's walls in plan: triangles of their footprints, six numbers each (world XZ × 3). */
export type MapWalls = { level: number; triangles: ArrayLike<number> }

/** One tile while it is being built, inside its row's dilated cells (with a margin all round). */
export type TileCells = {
  level: number
  /** Site cell index of `cells[0]`. */
  ci0: number
  cj0: number
  /** XZ of `cells[0]`'s lower corner, in the building's turned frame. */
  x0: number
  z0: number
  /** The frame's turn [cos, sin]: world x = x·cos − z·sin, world z = x·sin + z·cos. */
  turn: [number, number]
  /** Cells per buffer row. */
  stride: number
  /** The tile's first cell in the buffer. */
  i0: number
  j0: number
  /** Room index + 1 per cell, 0 outside. */
  cells: Uint16Array
  /** Every cell of the tile itself holds the same value (no edge inside). */
  uniform: boolean
  /** Immutable strip identity, retained when its exact raster inputs are unchanged. */
  revision?: object
}

type Cluster = {
  /** Tile rect, in tiles from the site origin. */
  tx0: number
  tz0: number
  tw: number
  th: number
  /** Per tile: 0 outside every room, room + 1 when uniform, −(atlas tile + 1) when detailed. */
  entries: Float32Array
}

type LevelMap = { y: number; building: number; clusters: Cluster[] }

const TILE_PATCH = TILE + 2 * MARGIN

type CachedTile = {
  key: string
  cells: Uint16Array
  uniform: boolean
  first: number
  detailBytes: Uint8Array | null
  majorityRoom: number
}

type CachedWallBuckets = {
  id: number
  cos: number
  sin: number
  triangles: ArrayLike<number>
  tiles: Map<number, number[]>
}

type WallTileSlice = {
  id: number
  triangles: ArrayLike<number>
  offsets: number[]
}

const wallTriangleIds = new WeakMap<object, number>()
let nextWallTriangleId = 1
function wallTriangleId(triangles: ArrayLike<number>): number {
  let id = wallTriangleIds.get(triangles as object)
  if (id === undefined) {
    id = nextWallTriangleId++
    wallTriangleIds.set(triangles as object, id)
  }
  return id
}

function tileCoordKey(absTx: number, absTz: number): number {
  return (absTx + 1_000_000) * 2_000_003 + (absTz + 1_000_000)
}

function roomSignature(ri: number, room: MapRoom): string {
  let sig = `${ri}:`
  const poly = room.polygon
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!
    sig += `${p[0]},${p[1]};`
  }
  const holes = room.holes
  if (holes?.length) {
    for (let h = 0; h < holes.length; h++) {
      sig += '|'
      const hole = holes[h]!
      for (let i = 0; i < hole.length; i++) {
        const p = hole[i]!
        sig += `${p[0]},${p[1]};`
      }
    }
  }
  return sig
}

export class RoomMap {
  /** The device's largest 2D texture side; set before `build`. */
  textureLimit = DEFAULT_TEXTURE_LIMIT
  private levels: LevelMap[] = []
  /** Level indices sorted by building, then height: the order the GPU searches in. */
  private order: number[] = []
  private position: number[] = []
  /** Per building: its range in `order`. */
  private buildingRange: [number, number][] = []
  /** Per building: the turn [cos, sin] that lays its walls along the cells. */
  private turns: [number, number][] = []
  private originX = 0
  private originZ = 0
  /** The directory's corner: it stays on the world axes, whatever the buildings' turns. */
  private dirX = 0
  private dirZ = 0
  private dirTiles = 8
  private dirW = 0
  private dirH = 0
  /** Per directory cell: the buildings whose rooms reach it. */
  private dirLists: number[][] = []
  private atlas = new Uint8Array(2)
  private atlasTilesW = 1
  private atlasTiles = 0
  private indexBytes = 0
  warnedOverflow = false

  readonly lut = new DaylightLut()
  readonly u = {
    origin: uniform(new Vector2()).setGroup(renderGroup) as N,
    dirOrigin: uniform(new Vector2()).setGroup(renderGroup) as N,
    /** The only building's turn (with `single`). */
    turn: uniform(new Vector2(1, 0)).setGroup(renderGroup) as N,
    dirTiles: uniform(8, 'int').setGroup(renderGroup),
    dirW: uniform(0, 'int').setGroup(renderGroup),
    dirH: uniform(0, 'int').setGroup(renderGroup),
    /** One building: its level range is the only candidate (no directory reads). */
    single: uniform(1, 'int').setGroup(renderGroup),
    singleCount: uniform(0, 'int').setGroup(renderGroup),
    /** Binary-search steps for the tallest building. */
    searchSteps: uniform(0, 'int').setGroup(renderGroup),
    atlasTilesW: uniform(1, 'int').setGroup(renderGroup),
    indexW: uniform(1, 'int').setGroup(renderGroup),
    index: this.lut.index,
    levels: this.lut.levels,
    atlas: lookupTexture(byteTexture(new Uint8Array(2), 1, 1)) as N,
  }
  private levelData = new Float32Array(8)
  private rooms: Pick<MapRoom, 'level' | 'crownY'>[] = []

  private tiles = new Map<string, CachedTile>()
  private wallBuckets = new Map<number, CachedWallBuckets>()
  reusedRows = 0
  builtRows = 0
  reusedTiles = 0
  builtTiles = 0

  /** Transfer CPU state and texture values without replacing shader node identities. */
  adopt(next: RoomMap) {
    for (const key of Object.keys(next)) {
      if (key === 'u' || key === 'lut' || key === 'roomAtNode') continue
      ;(this as any)[key] = (next as any)[key]
    }
    for (const key of Object.keys(this.u) as (keyof typeof this.u)[]) {
      const old = this.u[key].value
      this.u[key].value = next.u[key].value
      if (old instanceof DataTexture) old.dispose()
    }
  }

  dispose() {
    this.lut.dispose()
    this.tiles.clear()
    this.wallBuckets.clear()
    for (const node of Object.values(this.u))
      if (node.value instanceof DataTexture) node.value.dispose()
  }

  build(
    levels: MapLevel[],
    rooms: MapRoom[],
    onTile?: (tile: TileCells) => void | Generator<void>,
    walls: MapWalls[] = [],
  ) {
    for (const _ of this.buildSteps(levels, rooms, onTile, walls)) {
      /* synchronous reference */
    }
  }

  /**
   * Rebuild from rooms. `onTile` sees every built tile (the doorway search walks room edges).
   * `walls` keep a room from growing out through them: a wall's far side stays outside.
   */
  *buildSteps(
    levels: MapLevel[],
    rooms: MapRoom[],
    onTile?: (tile: TileCells) => void | Generator<void>,
    walls: MapWalls[] = [],
    previous?: RoomMap,
  ): Generator<void> {
    this.builtRows = 0
    this.reusedRows = 0
    this.builtTiles = 0
    this.reusedTiles = 0
    const previousTiles = previous?.tiles
    const previousWallBuckets = previous?.wallBuckets
    this.tiles = new Map()
    this.wallBuckets = new Map()
    this.levels = levels.map((l) => ({ y: l.y, building: l.building, clusters: [] }))
    this.order = levels
      .map((_, i) => i)
      .sort((a, b) => levels[a]!.building - levels[b]!.building || levels[a]!.y - levels[b]!.y)
    this.position = new Array(levels.length)
    this.order.forEach((level, pos) => {
      this.position[level] = pos
    })
    const buildings = levels.reduce((n, l) => Math.max(n, l.building + 1), 0)
    this.buildingRange = Array.from({ length: buildings }, () => [0, 0] as [number, number])
    this.order.forEach((level, pos) => {
      const range = this.buildingRange[levels[level]!.building]!
      if (range[1] === 0) range[0] = pos
      range[1]++
    })

    if (rooms.length > MAX_ROOMS)
      console.warn(`[daylight] ${rooms.length} rooms: only the first ${MAX_ROOMS} get room light`)

    // Each building's turn: the direction its room edges run along, folded to a quarter turn
    // (walls at right angles agree) and weighted by length.
    const sums = Array.from({ length: buildings }, () => [0, 0] as [number, number])
    for (const room of rooms.slice(0, MAX_ROOMS)) {
      yield
      const sum = sums[levels[room.level]?.building ?? -1]
      if (!sum) continue
      for (const ring of [room.polygon, ...(room.holes ?? [])])
        for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
          const dx = ring[a]![0] - ring[b]![0]
          const dz = ring[a]![1] - ring[b]![1]
          const length = Math.hypot(dx, dz)
          const angle = 4 * Math.atan2(dz, dx)
          sum[0] += length * Math.cos(angle)
          sum[1] += length * Math.sin(angle)
        }
    }
    // A building already square to the world keeps the plain frame, to the last bit.
    this.turns = sums.map(([c, s]) => {
      const angle = Math.hypot(c, s) < 1e-9 ? 0 : Math.atan2(s, c) / 4
      return Math.abs(angle) < 1e-9 ? IDENTITY : [Math.cos(angle), Math.sin(angle)]
    })
    const turnOf = (level: number) => this.turns[levels[level]?.building ?? -1] ?? IDENTITY
    const turned = (ring: [number, number][], [cos, sin]: [number, number]) =>
      ring.map(([x, z]) => [x * cos + z * sin, z * cos - x * sin] as [number, number])
    // From here on rooms and walls are in their building's turned frame.
    const used = rooms.slice(0, MAX_ROOMS).map((room) => {
      const turn = turnOf(room.level)
      return turn === IDENTITY
        ? room
        : {
            ...room,
            polygon: turned(room.polygon, turn),
            holes: room.holes?.map((hole) => turned(hole, turn)),
          }
    })
    this.rooms = used.map(({ level, crownY }) => ({ level, crownY }))
    const roomSigs = used.map((room, ri) => roomSignature(ri, room))

    // Site origin on the tile grid; every rect below is in whole tiles from it.
    let minX = Number.POSITIVE_INFINITY
    let minZ = Number.POSITIVE_INFINITY
    for (const room of used)
      for (const [x, z] of room.polygon) {
        minX = Math.min(minX, x)
        minZ = Math.min(minZ, z)
      }
    if (!Number.isFinite(minX)) minX = minZ = 0
    const originTx = Math.floor((minX - APRON) / TILE_M)
    const originTz = Math.floor((minZ - APRON) / TILE_M)
    this.originX = originTx * TILE_M
    this.originZ = originTz * TILE_M

    // Each room's tile rect (padded by the apron).
    const rects = used.map((room) => {
      let x0 = Number.POSITIVE_INFINITY
      let z0 = Number.POSITIVE_INFINITY
      let x1 = Number.NEGATIVE_INFINITY
      let z1 = Number.NEGATIVE_INFINITY
      for (const [x, z] of room.polygon) {
        x0 = Math.min(x0, x)
        z0 = Math.min(z0, z)
        x1 = Math.max(x1, x)
        z1 = Math.max(z1, z)
      }
      return {
        tx0: Math.floor((x0 - APRON) / TILE_M) - originTx,
        tz0: Math.floor((z0 - APRON) / TILE_M) - originTz,
        tx1: Math.floor((x1 + APRON) / TILE_M) - originTx,
        tz1: Math.floor((z1 + APRON) / TILE_M) - originTz,
      }
    })

    const atlasTilesW = Math.max(1, Math.floor(Math.min(this.textureLimit, 4096) / TILE))
    const atlasCapacity = atlasTilesW * Math.max(1, Math.floor(this.textureLimit / TILE))
    const detailTiles: Uint8Array[] = []
    const tileBuf = new Uint16Array(TILE_PATCH * TILE_PATCH)
    const tileScratch = new Uint16Array(TILE_PATCH * TILE_PATCH)
    const wallBuf = new Uint8Array(TILE_PATCH * TILE_PATCH)

    // Wall triangles per level and absolute 2D tile; unchanged walls reuse their turned triangles
    // and absolute tile buckets directly instead of rescanning every vertex.
    const wallTilesByLevel: Map<number, WallTileSlice[]>[] = levels.map(() => new Map())
    const reach = MARGIN * CELL + WALL_REACH
    for (let wi = 0; wi < walls.length; wi++) {
      const wall = walls[wi]!
      const levelTiles = wallTilesByLevel[wall.level]
      if (!levelTiles) continue
      const t = wall.triangles
      if (t.length < 6) continue
      const turn = turnOf(wall.level)
      const [cos, sin] = turn
      const id = wallTriangleId(t)
      let cachedWall = this.wallBuckets.get(id)
      if (!cachedWall || cachedWall.cos !== cos || cachedWall.sin !== sin) {
        const prevWall = previousWallBuckets?.get(id)
        if (prevWall && prevWall.cos === cos && prevWall.sin === sin) {
          cachedWall = prevWall
        } else {
          yield
          let turnedTris: ArrayLike<number> = t
          if (turn !== IDENTITY) {
            const out = new Float64Array(t.length)
            for (let k = 0; k + 1 < t.length; k += 2) {
              out[k] = t[k]! * cos + t[k + 1]! * sin
              out[k + 1] = t[k + 1]! * cos - t[k]! * sin
              if (k % 384 === 0) yield
            }
            turnedTris = out
          }
          const tiles = new Map<number, number[]>()
          for (let k = 0; k + 5 < turnedTris.length; k += 6) {
            if (k % 384 === 0) yield
            const xMin = Math.min(turnedTris[k]!, turnedTris[k + 2]!, turnedTris[k + 4]!)
            const xMax = Math.max(turnedTris[k]!, turnedTris[k + 2]!, turnedTris[k + 4]!)
            const zMin = Math.min(turnedTris[k + 1]!, turnedTris[k + 3]!, turnedTris[k + 5]!)
            const zMax = Math.max(turnedTris[k + 1]!, turnedTris[k + 3]!, turnedTris[k + 5]!)
            const txMin = Math.floor((xMin - reach) / TILE_M)
            const txMax = Math.floor((xMax + reach) / TILE_M)
            const tzMin = Math.floor((zMin - reach) / TILE_M)
            const tzMax = Math.floor((zMax + reach) / TILE_M)
            for (let tz = tzMin; tz <= tzMax; tz++) {
              for (let tx = txMin; tx <= txMax; tx++) {
                const tk = tileCoordKey(tx, tz)
                const list = tiles.get(tk)
                if (list) list.push(k)
                else tiles.set(tk, [k])
              }
            }
          }
          cachedWall = { id, cos, sin, triangles: turnedTris, tiles }
        }
        this.wallBuckets.set(id, cachedWall)
      }
      for (const [tk, offsets] of cachedWall.tiles) {
        const list = levelTiles.get(tk)
        const slice: WallTileSlice = { id, triangles: cachedWall.triangles, offsets }
        if (list) list.push(slice)
        else levelTiles.set(tk, [slice])
      }
      if ((wi & 127) === 127) yield
    }

    // Where rooms overlap (an automatic room under drawn ones, a unit around its rooms), the
    // smallest wins: rasterized last, so each level's rooms go largest first.
    const area = used.map((room) => Math.abs(ringArea(room.polygon)))
    const byLevel: number[][] = levels.map(() => [])
    used.forEach((room, ri) => {
      byLevel[room.level]?.push(ri)
      if (room.ceilingY === undefined) return
      // The CPU and shader both look up the highest floor below the point. Keep the
      // same room ID in empty slices of a tall hall, without allocating extra probes.
      for (let pos = this.position[room.level]! + 1; pos < this.order.length; pos++) {
        const index = this.order[pos]!
        const level = levels[index]!
        const floor = levels[room.level]!
        if (level.building !== floor.building || level.y + 0.12 >= room.ceilingY) break
        if (level.y > floor.y) byLevel[index]!.push(ri)
      }
    })
    // An authored room on this floor (including an open terrace) always wins over a
    // volume continued from below, regardless of polygon area.
    const rasterOrder = (a: number, b: number) =>
      levels[used[a]!.level]!.y - levels[used[b]!.level]!.y || area[b]! - area[a]! || a - b
    for (const list of byLevel) list.sort(rasterOrder)
    for (let li = 0; li < levels.length; li++) {
      const level = this.levels[li]!
      const levelTurn = turnOf(li)
      const turnTag = `${levelTurn[0]},${levelTurn[1]}`
      const levelWallTiles = wallTilesByLevel[li]!
      for (const members of clusterRooms(byLevel[li]!, rects)) {
        let tx0 = Number.POSITIVE_INFINITY
        let tz0 = Number.POSITIVE_INFINITY
        let tx1 = Number.NEGATIVE_INFINITY
        let tz1 = Number.NEGATIVE_INFINITY
        for (const ri of members) {
          const r = rects[ri]!
          tx0 = Math.min(tx0, r.tx0)
          tz0 = Math.min(tz0, r.tz0)
          tx1 = Math.max(tx1, r.tx1)
          tz1 = Math.max(tz1, r.tz1)
        }
        const cluster: Cluster = {
          tx0,
          tz0,
          tw: tx1 - tx0 + 1,
          th: tz1 - tz0 + 1,
          entries: new Float32Array((tx1 - tx0 + 1) * (tz1 - tz0 + 1)),
        }
        level.clusters.push(cluster)
        // Rooms per tile, from each room's own rect (in the raster order of `members`).
        const buckets: number[][] = Array.from({ length: cluster.entries.length }, () => [])
        for (const ri of members) {
          const r = rects[ri]!
          for (let tz = r.tz0; tz <= r.tz1; tz++)
            for (let tx = r.tx0; tx <= r.tx1; tx++)
              buckets[(tz - tz0) * cluster.tw + (tx - tx0)]!.push(ri)
        }
        for (let tz = tz0; tz <= tz1; tz++) {
          const absTz = originTz + tz
          const cj0 = tz * TILE - MARGIN
          const z0 = absTz * TILE_M - MARGIN * CELL
          let rowHasTiles = false
          let rowAllReused = true
          for (let tx = tx0; tx <= tx1; tx++) {
            const t = (tz - tz0) * cluster.tw + (tx - tx0)
            const tileRooms = buckets[t]!
            if (!tileRooms.length) continue
            rowHasTiles = true
            const absTx = originTx + tx
            const ci0 = tx * TILE - MARGIN
            const x0 = absTx * TILE_M - MARGIN * CELL
            const tileWalls = levelWallTiles.get(tileCoordKey(absTx, absTz))
            let tileKey = `${turnTag}|`
            for (let r = 0; r < tileRooms.length; r++) {
              if (r > 0) tileKey += '/'
              tileKey += roomSigs[tileRooms[r]!]!
            }
            if (tileWalls?.length) {
              tileKey += '|'
              if (tileWalls.length > 1) tileWalls.sort((a, b) => a.id - b.id)
              for (let w = 0; w < tileWalls.length; w++) {
                const slice = tileWalls[w]!
                if (w > 0) tileKey += ';'
                tileKey += `${slice.id}:`
                const offsets = slice.offsets
                for (let o = 0; o < offsets.length; o++) {
                  if (o > 0) tileKey += ','
                  tileKey += offsets[o]!
                }
              }
            }
            const address = `${li}|${absTx}|${absTz}`
            let entry = previousTiles?.get(address)
            let reused = false
            if (entry?.key === tileKey) {
              this.tiles.set(address, entry)
              this.reusedTiles++
              reused = true
            } else {
              rowAllReused = false
              tileBuf.fill(0)
              for (let r = 0; r < tileRooms.length; r++) {
                const ri = tileRooms[r]!
                rasterize(used[ri]!, ri + 1, tileBuf, TILE_PATCH, TILE_PATCH, x0, z0)
              }
              // Growth only fills empty cells: inside a big room there are none.
              if (tileBuf.includes(0)) {
                if (tileWalls?.length) {
                  wallBuf.fill(0)
                  for (let w = 0; w < tileWalls.length; w++) {
                    const slice = tileWalls[w]!
                    const tris = slice.triangles
                    const offsets = slice.offsets
                    for (let o = 0; o < offsets.length; o++) {
                      markWall(tris, offsets[o]!, wallBuf, TILE_PATCH, TILE_PATCH, x0, z0)
                    }
                  }
                }
                dilate(
                  tileBuf,
                  tileScratch,
                  TILE_PATCH,
                  TILE_PATCH,
                  tileWalls?.length ? wallBuf : undefined,
                )
              }
              const first = tileBuf[MARGIN * TILE_PATCH + MARGIN]!
              let same = true
              for (let j = MARGIN; j < MARGIN + TILE && same; j++) {
                const rowOff = j * TILE_PATCH + MARGIN
                for (let i = 0; i < TILE; i++) {
                  if (tileBuf[rowOff + i] !== first) {
                    same = false
                    break
                  }
                }
              }
              let detailBytes: Uint8Array | null = null
              if (!same) {
                detailBytes = new Uint8Array(TILE * TILE * 2)
                for (let j = 0; j < TILE; j++) {
                  const srcOff = (MARGIN + j) * TILE_PATCH + MARGIN
                  const dstOff = j * TILE * 2
                  for (let i = 0; i < TILE; i++) {
                    const v = tileBuf[srcOff + i]!
                    detailBytes[dstOff + i * 2] = v & 255
                    detailBytes[dstOff + i * 2 + 1] = v >> 8
                  }
                }
              }
              entry = {
                key: tileKey,
                cells: tileBuf.slice(),
                uniform: same,
                first,
                detailBytes,
                majorityRoom: -1,
              }
              this.tiles.set(address, entry)
              this.builtTiles++
            }
            if (entry.uniform) cluster.entries[t] = entry.first
            else if (detailTiles.length >= atlasCapacity) {
              // Out of atlas: the tile's most common room stands for all of it.
              if (!this.warnedOverflow) {
                console.warn('[daylight] room map atlas full: some room edges are coarse')
                this.warnedOverflow = true
              }
              if (entry.majorityRoom < 0)
                entry.majorityRoom = majority(entry.cells, TILE_PATCH, MARGIN)
              cluster.entries[t] = entry.majorityRoom
            } else {
              detailTiles.push(entry.detailBytes!)
              cluster.entries[t] = -detailTiles.length
            }
            const visits = onTile?.({
              level: li,
              ci0,
              cj0,
              x0,
              z0,
              turn: levelTurn,
              stride: TILE_PATCH,
              i0: MARGIN,
              j0: MARGIN,
              cells: entry.cells,
              uniform: entry.uniform,
              revision: entry,
            })
            if (visits) yield* visits
            if (!reused || (this.reusedTiles & 31) === 0) yield
          }
          if (rowHasTiles) {
            if (rowAllReused) this.reusedRows++
            else this.builtRows++
          }
        }
      }
    }

    // Atlas: detailed tiles in rows, two bytes (room + 1) per cell.
    this.atlasTilesW = atlasTilesW
    this.atlasTiles = detailTiles.length
    const atlasRows = Math.max(1, Math.ceil(detailTiles.length / atlasTilesW))
    const aw = atlasTilesW * TILE
    this.atlas = new Uint8Array(aw * atlasRows * TILE * 2)
    const tileRowBytes = TILE * 2
    for (let a = 0; a < detailTiles.length; a++) {
      const tile = detailTiles[a]!
      const ox = (a % atlasTilesW) * TILE
      const oz = Math.floor(a / atlasTilesW) * TILE
      for (let j = 0; j < TILE; j++) {
        const dst = ((oz + j) * aw + ox) * 2
        const src = j * tileRowBytes
        this.atlas.set(tile.subarray(src, src + tileRowBytes), dst)
      }
      if ((a & 31) === 31) yield
    }

    // Directory: per cell, the buildings whose clusters reach it (coarser cells on vast sites).
    // On the world axes: each cluster's rect, turned back, as a world box.
    const boxes: { building: number; x0: number; z0: number; x1: number; z1: number }[] = []
    for (const l of this.levels) {
      const [cos, sin] = this.turns[l.building] ?? IDENTITY
      for (const c of l.clusters) {
        const box = {
          building: l.building,
          x0: Number.POSITIVE_INFINITY,
          z0: Number.POSITIVE_INFINITY,
          x1: Number.NEGATIVE_INFINITY,
          z1: Number.NEGATIVE_INFINITY,
        }
        for (const tx of [c.tx0, c.tx0 + c.tw])
          for (const tz of [c.tz0, c.tz0 + c.th]) {
            const mx = this.originX + tx * TILE_M
            const mz = this.originZ + tz * TILE_M
            const x = mx * cos - mz * sin
            const z = mx * sin + mz * cos
            box.x0 = Math.min(box.x0, x)
            box.z0 = Math.min(box.z0, z)
            box.x1 = Math.max(box.x1, x)
            box.z1 = Math.max(box.z1, z)
          }
        boxes.push(box)
        yield
      }
    }
    this.dirX = boxes.reduce((min, box) => Math.min(min, box.x0), Number.POSITIVE_INFINITY)
    this.dirZ = boxes.reduce((min, box) => Math.min(min, box.z0), Number.POSITIVE_INFINITY)
    if (!boxes.length) this.dirX = this.dirZ = 0
    // Whole tiles; a hair under, so a box ending on a tile edge doesn't claim the next tile.
    const tiles = (metres: number) => Math.max(0, Math.ceil(metres / TILE_M - 1e-6))
    const maxTx = boxes.reduce((max, box) => Math.max(max, tiles(box.x1 - this.dirX)), 0)
    const maxTz = boxes.reduce((max, box) => Math.max(max, tiles(box.z1 - this.dirZ)), 0)
    this.dirTiles = Math.max(8, Math.ceil(Math.sqrt((maxTx * maxTz) / MAX_DIR_CELLS)))
    this.dirW = Math.max(1, Math.ceil(maxTx / this.dirTiles))
    this.dirH = Math.max(1, Math.ceil(maxTz / this.dirTiles))
    this.dirLists = Array.from({ length: this.dirW * this.dirH }, () => [])
    const dirCell = (metres: number) => Math.floor(metres / TILE_M / this.dirTiles)
    for (const box of boxes)
      for (
        let dz = dirCell(box.z0 - this.dirZ + 1e-6);
        dz <= Math.min(this.dirH - 1, dirCell(box.z1 - this.dirZ - 1e-6));
        dz++
      )
        for (
          let dx = dirCell(box.x0 - this.dirX + 1e-6);
          dx <= Math.min(this.dirW - 1, dirCell(box.x1 - this.dirX - 1e-6));
          dx++
        ) {
          const list = this.dirLists[dz * this.dirW + dx]!
          if (!list.includes(box.building)) list.push(box.building)
          yield
        }

    yield* this.upload()
  }

  /** CPU lookup in assembled space (same rule as the shader). */
  roomAt(x: number, y: number, z: number): number {
    const dx = Math.floor((x - this.dirX) / TILE_M / this.dirTiles)
    const dz = Math.floor((z - this.dirZ) / TILE_M / this.dirTiles)
    if (dx < 0 || dz < 0 || dx >= this.dirW || dz >= this.dirH) return -1
    for (const b of this.dirLists[dz * this.dirW + dx]!) {
      const [start, count] = this.buildingRange[b]!
      let found = start
      for (let pos = start; pos < start + count; pos++)
        if (this.levels[this.order[pos]!]!.y <= y - 0.12) found = pos
      // The point in the building's turned frame.
      const [cos, sin] = this.turns[b]!
      const mx = x * cos + z * sin
      const mz = z * cos - x * sin
      const tx = Math.floor((mx - this.originX) / TILE_M)
      const tz = Math.floor((mz - this.originZ) / TILE_M)
      const level = this.order[found]!
      const room = this.levelRoomAt(level, mx, mz, tx, tz)
      if (room < 0) continue
      const { level: own, crownY = Infinity } = this.rooms[room]!
      if (own === level || y <= crownY) return room
    }
    return -1
  }

  /**
   * A level's room at a point of its building's frame; clusters' rects can overlap (a wing around
   * a courtyard pavilion).
   */
  private levelRoomAt(li: number, x: number, z: number, tx: number, tz: number) {
    for (const c of this.levels[li]!.clusters) {
      const lx = tx - c.tx0
      const lz = tz - c.tz0
      if (lx < 0 || lz < 0 || lx >= c.tw || lz >= c.th) continue
      const e = c.entries[lz * c.tw + lx]!
      if (e > 0) return e - 1
      if (e === 0) continue
      const a = -e - 1
      const ci = Math.floor((x - this.originX) / CELL) - tx * TILE
      const cj = Math.floor((z - this.originZ) / CELL) - tz * TILE
      const aw = this.atlasTilesW * TILE
      const k =
        ((Math.floor(a / this.atlasTilesW) * TILE + cj) * aw + (a % this.atlasTilesW) * TILE + ci) *
        2
      const room = this.atlas[k]! + this.atlas[k + 1]! * 256 - 1
      if (room >= 0) return room
    }
    return -1
  }

  /** The level stacked right above `level` in its building, or −1. */
  levelAbove(level: number): number {
    const pos = this.position[level]
    if (pos === undefined) return -1
    const next = this.order[pos + 1]
    return next !== undefined && this.levels[next]!.building === this.levels[level]!.building
      ? next
      : -1
  }

  /** Index the GPU uses for `level` (rooms store it). */
  gpuLevel(level: number): number {
    return this.position[level] ?? 0
  }

  /**
   * Live presentation per level (input order): explode offset, whether it is shown, and whether
   * the levels over it are hidden (its rooms open to the sky from above).
   */
  setPresentation(offsets: number[], shown: boolean[], focused: boolean[]) {
    let changed = false
    this.order.forEach((level, pos) => {
      const off = Math.fround(offsets[level] ?? 0)
      const flags = (focused[level] ? 1 : 0) + (shown[level] !== false ? 2 : 0)
      const t = pos * 8
      const liveY = Math.fround(this.levels[level]!.y + (offsets[level] ?? 0))
      if (this.levelData[t] !== liveY) {
        this.levelData[t] = liveY
        changed = true
      }
      if (this.levelData[t + 6] !== off || this.levelData[t + 7] !== flags) {
        this.levelData[t + 6] = off
        this.levelData[t + 7] = flags
        changed = true
      }
    })
    if (changed) this.u.levels.value.version++
  }

  memoryBytes() {
    return this.atlas.byteLength + this.indexBytes + this.levelData.byteLength
  }

  get stats() {
    return { atlasTiles: this.atlasTiles, dirW: this.dirW, dirH: this.dirH }
  }

  private *upload(): Generator<void> {
    // index: [directory cells] [directory lists] [clusters, 2 texels] [entries]
    const dirCells = this.dirW * this.dirH
    const listTexels = this.dirLists.reduce((s, l) => s + l.length, 0)
    const clusterCount = this.levels.reduce((s, l) => s + l.clusters.length, 0)
    const entryTexels = this.levels.reduce(
      (s, l) => s + l.clusters.reduce((t, c) => t + c.entries.length, 0),
      0,
    )
    const texels = dirCells + listTexels + clusterCount * 2 + entryTexels + 1
    // As wide as the device allows, so a vast site's directory still fits.
    const indexW = Math.min(this.textureLimit, 4096)
    const rows = Math.max(1, Math.ceil(texels / indexW))
    if (rows > this.textureLimit)
      console.warn('[daylight] room map index exceeds the device texture limit')
    const index = new Float32Array(indexW * rows * 4)
    let list = dirCells
    for (const [c, buildings] of this.dirLists.entries()) {
      index[c * 4] = list
      index[c * 4 + 1] = buildings.length
      for (const b of buildings) {
        const [start, count] = this.buildingRange[b]!
        index.set([start, count, ...this.turns[b]!], list * 4)
        list++
      }
      if (c % 128 === 0) yield
    }
    const clusterStart = new Array<number>(this.levels.length).fill(0)
    let cluster = list
    let entry = list + clusterCount * 2
    for (const [li, l] of this.levels.entries()) {
      clusterStart[li] = cluster
      for (const c of l.clusters) {
        index.set([c.tx0, c.tz0, c.tw, c.th, entry, 0, 0, 0], cluster * 4)
        for (let k = 0; k < c.entries.length; k++) {
          index[(entry + k) * 4] = c.entries[k]!
          if (k % 256 === 0) yield
        }
        entry += c.entries.length
        cluster += 2
      }
      yield
    }
    this.indexBytes = index.byteLength

    // levels (GPU order): [liveY, clusterStart, clusterCount, 0] [0, 0, offset, flags]
    const levelRows = Math.max(1, Math.ceil((this.order.length * 2) / LEVEL_W))
    this.levelData = new Float32Array(LEVEL_W * levelRows * 4)
    this.order.forEach((level, pos) => {
      const l = this.levels[level]!
      this.levelData.set([l.y, clusterStart[level]!, l.clusters.length, 0, 0, 0, 0, 2], pos * 8)
    })

    const aw = this.atlasTilesW * TILE
    this.u.indexW.value = indexW
    this.u.index.value = daylightTable(index, indexW)
    yield
    this.u.levels.value = daylightTable(this.levelData, LEVEL_W)
    yield
    replace(this.u.atlas, byteTexture(this.atlas, aw, this.atlas.length / 2 / aw))
    ;(this.u.origin.value as Vector2).set(this.originX, this.originZ)
    ;(this.u.dirOrigin.value as Vector2).set(this.dirX, this.dirZ)
    ;(this.u.turn.value as Vector2).set(...(this.turns[0] ?? IDENTITY))
    this.u.dirTiles.value = this.dirTiles
    this.u.dirW.value = this.dirW
    this.u.dirH.value = this.dirH
    this.u.atlasTilesW.value = this.atlasTilesW
    this.u.single.value = this.buildingRange.length <= 1 ? 1 : 0
    this.u.singleCount.value = this.buildingRange[0]?.[1] ?? 0
    this.u.searchSteps.value = this.buildingRange.reduce(
      (steps, [, count]) => Math.max(steps, Math.ceil(Math.log2(count + 1))),
      0,
    )
  }

  // ---- TSL ---------------------------------------------------------------------------------

  private indexTexel(i: N): N {
    return this.lut.indexTexel(int(i))
  }

  /** [liveY, clusterStart, clusterCount, 0] of the level at GPU position `pos`. */
  levelTexel0(pos: N): N {
    const k = int(pos).mul(2)
    return this.lut.levelTexel(k)
  }

  /** [0, 0, offset, flags] of the level at GPU position `pos`. */
  levelTexel1(pos: N): N {
    const k = int(pos).mul(2).add(1)
    return this.lut.levelTexel(k)
  }

  /** Room index (−1 outside) at a world-space position (live heights). */
  roomAtNode = Fn(([p]: [N]) => {
    const u = this.u
    const room = int(-1).toVar()
    // Candidate buildings: the only one, or the directory cell's list.
    const count = int(0).toVar()
    const listStart = int(0).toVar()
    If(u.single.equal(1), () => {
      count.assign(1)
    }).Else(() => {
      const dir = ivec2((floor as N)(p.xz.sub(u.dirOrigin).div(TILE_M).div(u.dirTiles)))
      If(
        dir.x
          .greaterThanEqual(0)
          .and(dir.y.greaterThanEqual(0))
          .and(dir.x.lessThan(u.dirW))
          .and(dir.y.lessThan(u.dirH)),
        () => {
          const d = this.indexTexel(dir.y.mul(u.dirW).add(dir.x))
          listStart.assign(int(d.x))
          count.assign(int(d.y))
        },
      )
    })
    const y = p.y.sub(0.12)
    Loop({ start: int(0), end: count, type: 'int', condition: '<' }, ({ i }: N) => {
      If(room.lessThan(0), () => {
        const start = int(0).toVar()
        const levels = u.singleCount.toVar()
        const turn = u.turn.toVar()
        If(u.single.equal(0), () => {
          const range = this.indexTexel(listStart.add(i))
          start.assign(int(range.x))
          levels.assign(int(range.y))
          turn.assign(range.zw)
        })
        // The point in the building's turned frame, from the site origin.
        const m = vec2(p.x.mul(turn.x).add(p.z.mul(turn.y)), p.z.mul(turn.x).sub(p.x.mul(turn.y)))
          .sub(u.origin)
          .toVar()
        const tile = ivec2((floor as N)(m.div(TILE_M))).toVar()
        // Last level of the building whose live floor is at or below the point (else its lowest).
        const lo = start.toVar()
        const hi = start.add(levels).sub(1).toVar()
        const found = start.toVar()
        Loop({ start: int(0), end: u.searchSteps, type: 'int', condition: '<' }, () => {
          If(lo.lessThanEqual(hi), () => {
            const mid = lo.add(hi).div(2)
            If(this.levelTexel0(mid).x.lessThanEqual(y), () => {
              found.assign(mid)
              lo.assign(mid.add(1))
            }).Else(() => {
              hi.assign(mid.sub(1))
            })
          })
        })
        const level = this.levelTexel0(found)
        // Clusters' rects can overlap: the first one holding a room at the point wins.
        Loop({ start: int(0), end: int(level.z), type: 'int', condition: '<' }, ({ i: c }: N) => {
          If(room.lessThan(0), () => {
            const base = int(level.y).add(c.mul(2))
            const rect = this.indexTexel(base)
            const local = tile.sub(ivec2(int(rect.x), int(rect.y)))
            If(
              local.x
                .greaterThanEqual(0)
                .and(local.y.greaterThanEqual(0))
                .and(local.x.lessThan(int(rect.z)))
                .and(local.y.lessThan(int(rect.w))),
              () => {
                const entryStart = int(this.indexTexel(base.add(1)).x)
                const e = this.indexTexel(entryStart.add(local.y.mul(int(rect.z))).add(local.x)).x
                If(e.greaterThan(0.5), () => {
                  room.assign(int(round(e)).sub(1))
                }).ElseIf(e.lessThan(-0.5), () => {
                  const a = int(round(e.negate())).sub(1)
                  const cell = ivec2((floor as N)(m.div(CELL))).sub(tile.mul(TILE))
                  const at = ivec2(
                    a.mod(u.atlasTilesW).mul(TILE).add(cell.x),
                    a.div(u.atlasTilesW).mul(TILE).add(cell.y),
                  )
                  const texel = u.atlas.load(at)
                  const id = int(round(texel.x.mul(255))).add(int(round(texel.y.mul(255))).mul(256))
                  room.assign(id.sub(1))
                })
              },
            )
          })
        })
      })
    })
    return room
  })
}

// ---- build helpers --------------------------------------------------------------------------

const IDENTITY: [number, number] = [1, 0]

/** Groups a level's rooms whose padded tile rects lie within `CLUSTER_GAP` tiles of each other. */
function clusterRooms(
  members: number[],
  rects: { tx0: number; tz0: number; tx1: number; tz1: number }[],
): number[][] {
  const parent = members.map((_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!
      i = parent[i]!
    }
    return i
  }
  const order = members
    .map((_, i) => i)
    .sort((a, b) => rects[members[a]!]!.tx0 - rects[members[b]!]!.tx0)
  for (let a = 0; a < order.length; a++) {
    const ra = rects[members[order[a]!]!]!
    for (let b = a + 1; b < order.length; b++) {
      const rb = rects[members[order[b]!]!]!
      if (rb.tx0 > ra.tx1 + CLUSTER_GAP) break
      if (rb.tz0 <= ra.tz1 + CLUSTER_GAP && ra.tz0 <= rb.tz1 + CLUSTER_GAP)
        parent[find(order[a]!)] = find(order[b]!)
    }
  }
  const groups = new Map<number, number[]>()
  members.forEach((ri, i) => {
    const root = find(i)
    const group = groups.get(root)
    if (group) group.push(ri)
    else groups.set(root, [ri])
  })
  return [...groups.values()]
}

function ringArea(ring: [number, number][]) {
  let a = 0
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++)
    a += ring[j]![0] * ring[i]![1] - ring[i]![0] * ring[j]![1]
  return a / 2
}

/** Scanline fill of a room (holes subtracted, even-odd) at cell centres. */
function rasterize(
  room: MapRoom,
  value: number,
  cells: Uint16Array,
  width: number,
  height: number,
  x0: number,
  z0: number,
) {
  const rings = [room.polygon, ...(room.holes ?? [])]
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [, z] of room.polygon) {
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z)
  }
  const j0 = Math.max(0, Math.floor((minZ - z0) / CELL))
  const j1 = Math.min(height - 1, Math.ceil((maxZ - z0) / CELL))
  const xs: number[] = []
  for (let j = j0; j <= j1; j++) {
    const z = z0 + (j + 0.5) * CELL
    xs.length = 0
    for (const ring of rings)
      for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
        const [xa, za] = ring[a]!
        const [xb, zb] = ring[b]!
        if (za > z !== zb > z) xs.push(((xb - xa) * (z - za)) / (zb - za) + xa)
      }
    xs.sort((p, q) => p - q)
    for (let k = 0; k + 1 < xs.length; k += 2) {
      // Cells whose centre lies in (xs[k], xs[k+1]].
      const i0 = Math.max(0, Math.floor((xs[k]! - x0) / CELL - 0.5) + 1)
      const i1 = Math.min(width - 1, Math.floor((xs[k + 1]! - x0) / CELL - 0.5))
      if (i1 >= i0) cells.fill(value, j * width + i0, j * width + i1 + 1)
    }
  }
}

/** Marks the cells one footprint triangle (`t[at…at+5]`, world XZ) reaches. */
function markWall(
  t: ArrayLike<number>,
  at: number,
  wall: Uint8Array,
  width: number,
  height: number,
  x0: number,
  z0: number,
) {
  const zMin = Math.min(t[at + 1]!, t[at + 3]!, t[at + 5]!)
  const zMax = Math.max(t[at + 1]!, t[at + 3]!, t[at + 5]!)
  const j0 = Math.max(0, Math.ceil((zMin - WALL_REACH - z0) / CELL - 0.5))
  const j1 = Math.min(height - 1, Math.floor((zMax + WALL_REACH - z0) / CELL - 0.5))
  for (let j = j0; j <= j1; j++) {
    // The triangle's x extent inside the band of z this row's cell centres reach.
    const lo = z0 + (j + 0.5) * CELL - WALL_REACH
    const hi = lo + 2 * WALL_REACH
    let xMin = Number.POSITIVE_INFINITY
    let xMax = Number.NEGATIVE_INFINITY
    // Visit each directed edge once. Keep multiply-before-divide at both
    // crossings: reassociating the slope can change a boundary cell by one ulp.
    let xa = t[at + 4]!
    let za = t[at + 5]!
    for (let b = at; b < at + 6; b += 2) {
      const xb = t[b]!
      const zb = t[b + 1]!
      if (za >= lo && za <= hi) {
        xMin = Math.min(xMin, xa)
        xMax = Math.max(xMax, xa)
      }
      if (za < lo !== zb < lo) {
        const x = xa + ((xb - xa) * (lo - za)) / (zb - za)
        xMin = Math.min(xMin, x)
        xMax = Math.max(xMax, x)
      }
      if (za < hi !== zb < hi) {
        const x = xa + ((xb - xa) * (hi - za)) / (zb - za)
        xMin = Math.min(xMin, x)
        xMax = Math.max(xMax, x)
      }
      xa = xb
      za = zb
    }
    if (xMin > xMax) continue
    const i0 = Math.max(0, Math.ceil((xMin - WALL_REACH - x0) / CELL - 0.5))
    const i1 = Math.min(width - 1, Math.floor((xMax + WALL_REACH - x0) / CELL - 0.5))
    if (i0 === i1) wall[j * width + i0] = 1
    else if (i1 > i0) wall.fill(1, j * width + i0, j * width + i1 + 1)
  }
}

/**
 * Two passes of 4-neighbour growth into empty cells: wall thickness and polygon slop resolve.
 * A room grows into a wall but never out of it: past a wall's far face is outside, wherever the
 * room's outline runs inside the wall (its centre line, or either face).
 */
function dilate(
  cells: Uint16Array,
  scratch: Uint16Array,
  width: number,
  height: number,
  wall?: Uint8Array,
) {
  for (let pass = 0; pass < 2; pass++) {
    scratch.set(cells)
    for (let row = width; row < (height - 1) * width; row += width) {
      for (let k = row + 1; k < row + width - 1; k++) {
        if (scratch[k]) continue
        const left = scratch[k - 1]!
        const right = scratch[k + 1]!
        const up = scratch[k - width]!
        const down = scratch[k + width]!
        if (!(left | right | up | down)) continue
        // Preserve the left/right/up/down tie break at shared boundaries.
        if (!wall || wall[k]) cells[k] = left || right || up || down
        else if (left && !wall[k - 1]) cells[k] = left
        else if (right && !wall[k + 1]) cells[k] = right
        else if (up && !wall[k - width]) cells[k] = up
        else if (down && !wall[k + width]) cells[k] = down
      }
    }
  }
}

/** The most common value among a tile's own cells. */
function majority(cells: Uint16Array, stride: number, i0: number) {
  const counts = new Map<number, number>()
  for (let j = MARGIN; j < MARGIN + TILE; j++)
    for (let i = i0; i < i0 + TILE; i++) {
      const v = cells[j * stride + i]!
      counts.set(v, (counts.get(v) ?? 0) + 1)
    }
  let best = 0
  let bestCount = -1
  for (const [v, c] of counts)
    if (c > bestCount) {
      best = v
      bestCount = c
    }
  return best
}

function byteTexture(data: Uint8Array, width: number, height: number) {
  const tex = new DataTexture(data, width, height, RGFormat, UnsignedByteType)
  tex.magFilter = tex.minFilter = NearestFilter
  tex.needsUpdate = true
  return tex
}

function replace(node: N, tex: DataTexture) {
  const previous = node.value as DataTexture
  node.value = tex
  previous.dispose()
}
