type Position = readonly [number, number, number]
type Ring = 0 | 1 | 2 | 3
export type RingTier = 'micro' | 'furniture' | 'architecture' | 'landmark'

/** Eligibility is semantic. Only enclosed props (<0.65 m) and furniture (up to 3.5 m)
 * should opt into fading. Exterior shells must be registered as landmarks. */
export type RingItem<Id> = {
  id: Id
  center: Position
  radius: number
  tier: RingTier
}

const lastRing = { micro: 0, furniture: 1, architecture: 2, landmark: 3 } as const

type Transition<Id> = { id: Id; from: Ring; to: Ring }
type Entry<Id> = {
  x: number
  y: number
  z: number
  radius: number
  limit: Ring
  ring: Ring | null
  visible: boolean
  change: Transition<Id>
  cell: Cell<Id>
  slot: number
}
type Cell<Id> = {
  key: string
  slot: number
  entries: Entry<Id>[]
  revisitAt: number
}

export type RingDelta<Id> = {
  readonly enteredIds: readonly Id[]
  readonly exitedIds: readonly Id[]
  readonly ringTransitions: readonly Readonly<Transition<Id>>[]
  readonly radii: Readonly<{
    microStart: number
    microEnd: number
    furnitureStart: number
    furnitureEnd: number
    architectureEnd: number
    enabled: boolean
  }>
}

/** Sparse 8 × 6 × 8 m grid. A sphere lives in its center cell exactly once, even
 * when it spans many storeys. Registration and removal use swap-delete throughout.
 * Distances are to the sphere surface, so large structures never disappear early. */
export class ConcentricRingGrid<Id extends string | number = string> {
  private readonly byId = new Map<Id, Entry<Id>>()
  private readonly byCell = new Map<string, Cell<Id>>()
  private readonly cells: Cell<Id>[] = []
  private readonly enteredIds: Id[] = []
  private readonly exitedIds: Id[] = []
  private readonly ringTransitions: Transition<Id>[] = []
  private readonly radii = {
    microStart: 13,
    microEnd: 18,
    furnitureStart: 38,
    furnitureEnd: 45,
    architectureEnd: 120,
    enabled: true,
  }
  private readonly delta = {
    enteredIds: this.enteredIds,
    exitedIds: this.exitedIds,
    ringTransitions: this.ringTransitions,
    radii: this.radii,
  }
  private x = 0
  private y = 0
  private z = 0
  private scale = 1
  private travel = 0
  private dirty = false

  /** Dithered draws must be submitted as soon as the first pixel can return.
   * Other consumers retain the coarser 0.5 m scan and inner hysteresis. */
  constructor(private readonly options: { restoreAtFadeEnd?: boolean } = {}) {}

  /** Upsert a world-space sphere. New items start outside the submitted set. */
  register({ id, center: [x, y, z], radius, tier }: RingItem<Id>): void {
    if (!Number.isFinite(x + y + z + radius) || radius < 0) {
      throw new RangeError('Expected a finite world sphere with non-negative radius')
    }
    const previous = this.byId.get(id)
    if (previous) this.unregister(id)
    const key = `${Math.floor(x / 8)},${Math.floor(y / 6)},${Math.floor(z / 8)}`
    let cell = this.byCell.get(key)
    if (!cell) {
      cell = { key, slot: this.cells.length, entries: [], revisitAt: 0 }
      this.byCell.set(key, cell)
      this.cells.push(cell)
    }
    const entry: Entry<Id> = {
      x,
      y,
      z,
      radius,
      limit: lastRing[tier],
      ring: previous?.ring ?? null,
      visible: previous?.visible ?? false,
      change: previous?.change ?? { id, from: 0, to: 0 },
      cell,
      slot: cell.entries.length,
    }
    cell.entries.push(entry)
    this.byId.set(id, entry)
    cell.revisitAt = 0
    this.dirty = true
  }

  /** The owner removes the renderable itself. No delayed exit for a deleted id. */
  unregister(id: Id): void {
    const entry = this.byId.get(id)
    if (!entry) return
    this.byId.delete(id)
    const { cell, slot } = entry
    const tail = cell.entries.pop()!
    if (tail !== entry) {
      cell.entries[slot] = tail
      tail.slot = slot
    }
    if (cell.entries.length === 0) {
      this.byCell.delete(cell.key)
      const last = this.cells.pop()!
      if (last !== cell) {
        this.cells[cell.slot] = last
        last.slot = cell.slot
      }
    }
  }

  /** Borrowed result, including transition records. Consume before the next call.
   * Pass a continuously varying DRS scale. Capture overrides never erase hysteresis. */
  updateCamera(pos: Position, options?: { radiusScale?: number; bypass?: boolean }): RingDelta<Id> {
    const { enteredIds, exitedIds, ringTransitions, radii } = this
    enteredIds.length = exitedIds.length = ringTransitions.length = 0
    const bypass = options?.bypass === true
    const wasBypassed = !radii.enabled
    const toggle = bypass !== wasBypassed
    const requested = options?.radiusScale ?? 1
    const scale = Number.isFinite(requested) ? Math.min(1, Math.max(0.65, requested)) : 1
    const dx = pos[0] - this.x
    const dy = pos[1] - this.y
    const dz = pos[2] - this.z
    const moveSq = dx * dx + dy * dy + dz * dz
    if (!Number.isFinite(moveSq)) throw new RangeError('Expected a finite camera displacement')
    const stationary = this.options.restoreAtFadeEnd ? moveSq === 0 : moveSq < 0.25
    if (!toggle && !this.dirty && (bypass || (stationary && scale === this.scale))) {
      return this.delta
    }
    this.dirty = false
    this.x = pos[0]
    this.y = pos[1]
    this.z = pos[2]
    // By the triangle inequality a boundary can close at most this much. Each
    // cell remembers the smallest remaining margin from its last exact scan.
    this.travel += Math.sqrt(moveSq) + 120 * Math.abs(scale - this.scale)
    this.scale = scale
    const factor = bypass ? Infinity : scale
    radii.enabled = !bypass
    radii.microStart = 13 * factor
    radii.microEnd = 18 * factor
    radii.furnitureStart = 38 * factor
    radii.furnitureEnd = 45 * factor
    radii.architectureEnd = 120 * factor
    const near = this.options.restoreAtFadeEnd ? radii.microEnd : 16 * factor
    const mid = this.options.restoreAtFadeEnd ? radii.furnitureEnd : 40 * factor
    const far = 110 * factor

    for (let i = 0; i < this.cells.length; i++) {
      const cell = this.cells[i]!
      if (!toggle && cell.revisitAt > this.travel) continue
      let margin = Infinity
      for (let j = 0; j < cell.entries.length; j++) {
        const entry = cell.entries[j]!
        const old = entry.ring
        let ring: Ring = 0
        if (!bypass) {
          const x = entry.x - this.x
          const y = entry.y - this.y
          const z = entry.z - this.z
          const d = Math.sqrt(x * x + y * y + z * z) - entry.radius
          const prior = old ?? 0
          if (d > (prior > 2 ? far : radii.architectureEnd)) {
            ring = 3
            margin = Math.min(margin, d - far)
          } else if (d > (prior > 1 ? mid : radii.furnitureEnd)) {
            ring = 2
            margin = Math.min(margin, d - mid, radii.architectureEnd - d)
          } else if (d > (prior > 0 ? near : radii.microEnd)) {
            ring = 1
            margin = Math.min(margin, d - near, radii.furnitureEnd - d)
          } else {
            margin = Math.min(margin, radii.microEnd - d)
          }
          entry.ring = ring
        } else if (old === null) {
          entry.ring = 0
        }
        const { change } = entry
        const visible = ring <= entry.limit
        if (visible !== entry.visible) {
          entry.visible = visible
          if (visible) enteredIds.push(change.id)
          else exitedIds.push(change.id)
        }
        if (old === null) continue
        const from = wasBypassed ? 0 : old
        if (from !== ring) {
          change.from = from
          change.to = ring
          ringTransitions.push(change)
        }
      }
      cell.revisitAt = this.travel + margin - 1e-8
    }
    return this.delta
  }
}
