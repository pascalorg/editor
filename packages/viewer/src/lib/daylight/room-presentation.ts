import type { Box3 } from 'three'
import type { CaptureRoom, CaptureTopology } from './room-capture-bounds'

type Level = { shown: boolean; offset: number }

// Hiding a storey or moving it only changes the reflections that could see it.
// Remember what each capture reached, and compare that with the levels that changed.
export class RoomPresentation {
  private levels: Level[] = []
  private changed = new Map<number, Level>()
  private readonly captured = new Map<number, Box3>()

  /** Records the presented levels. Returns whether any differs from the previous call. */
  update(offsets: readonly number[], shown: readonly boolean[]) {
    this.changed.clear()
    const levels = shown.map((visible, i) => ({
      shown: visible,
      // Sub-pixel transform noise must not restart the quiet interval.
      offset: Math.round((offsets[i] ?? 0) * 1e4) / 1e4,
    }))
    for (let i = 0; i < Math.max(levels.length, this.levels.length); i++) {
      const before = this.levels[i] ?? { shown: false, offset: 0 }
      const after = levels[i]
      if (before.shown !== after?.shown || before.offset !== after.offset)
        this.changed.set(i, before)
    }
    this.levels = levels
    return this.changed.size > 0
  }

  capturing(room: number, bounds: Box3) {
    this.captured.set(room, bounds)
  }

  clear() {
    this.captured.clear()
  }

  /**
   * Splits the resident rooms touched by the last change: `moved` with their own level, `stale`
   * because another level within their capture changed. Hiding a room's own level alters nothing
   * it reflects, so it keeps its layer for when the level returns.
   */
  affected(
    residents: Iterable<number>,
    rooms: readonly CaptureRoom[],
    topology: CaptureTopology | undefined,
  ) {
    const moved: number[] = []
    const stale: number[] = []
    for (const index of residents) {
      const room = rooms[index]!
      const own = this.changed.get(room.levelIndex)
      if (own && own.offset !== this.levels[room.levelIndex]?.offset) {
        moved.push(index)
        continue
      }
      const bounds = this.captured.get(index)
      if (!bounds) continue
      for (const [level, before] of this.changed) {
        if (level === room.levelIndex) continue
        const reached = [before.offset, this.levels[level]?.offset ?? 0].some((offset) =>
          this.reaches(bounds, room, level, offset, rooms, topology),
        )
        if (!reached) continue
        stale.push(index)
        break
      }
    }
    return { moved, stale }
  }

  private reaches(
    bounds: Box3,
    room: CaptureRoom,
    level: number,
    offset: number,
    rooms: readonly CaptureRoom[],
    topology: CaptureTopology | undefined,
  ) {
    const levels = topology?.levels
    const own = levels?.[room.levelIndex]
    const other = levels?.[level]
    // Without a topology nothing bounds the level's facade or roof.
    if (!own || !other) return true
    if (own.building !== other.building)
      return rooms.some(({ levelIndex, bounds: { min, max } }) => {
        if (levelIndex !== level) return false
        return (
          min.x - 1 < bounds.max.x &&
          max.x + 1 > bounds.min.x &&
          min.z - 1 < bounds.max.z &&
          max.z + 1 > bounds.min.z &&
          min.y + offset - 1 < bounds.max.y &&
          max.y + offset + 1 > bounds.min.y
        )
      })
    // Slabs, facades and roofs extend past the rooms. Use the whole storey instead.
    let top = Infinity
    for (const next of levels!)
      if (next.building === other.building && next.y > other.y) top = Math.min(top, next.y)
    return other.y + offset < bounds.max.y && top + offset > bounds.min.y
  }
}
