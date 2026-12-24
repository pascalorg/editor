type CellKey = `${number},${number}`

interface GridCell {
  itemIds: Set<string>
}

interface ItemBounds {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

interface SpatialGridConfig {
  cellSize: number // e.g., 0.5 meters = Sims-style half-tile
}

const MAX_CELLS = 4096
export class SpatialGrid {
  // Site-scale geometry is rare and may cover millions of floor cells.
  private readonly oversized = new Set<string>()
  private readonly cells = new Map<CellKey, GridCell>()
  private readonly itemCells = new Map<string, Set<CellKey>>() // reverse lookup
  private readonly itemBounds = new Map<string, ItemBounds>() // actual AABB for narrow-phase

  private readonly config: SpatialGridConfig

  constructor(config: SpatialGridConfig) {
    this.config = config
  }

  private posToCell(x: number, z: number): [number, number] {
    return [Math.floor(x / this.config.cellSize), Math.floor(z / this.config.cellSize)]
  }

  private cellKey(cx: number, cz: number): CellKey {
    return `${cx},${cz}`
  }

  // Compute the axis-aligned bounding box for a rotated item
  private getAABB(
    position: [number, number, number],
    dimensions: [number, number, number],
    rotation: [number, number, number],
  ): ItemBounds {
    const [x, , z] = position
    const [w, , d] = dimensions
    const yRot = rotation[1]

    const cos = Math.abs(Math.cos(yRot))
    const sin = Math.abs(Math.sin(yRot))
    const rotatedW = w * cos + d * sin
    const rotatedD = w * sin + d * cos

    return {
      minX: x - rotatedW / 2,
      maxX: x + rotatedW / 2,
      minZ: z - rotatedD / 2,
      maxZ: z + rotatedD / 2,
    }
  }

  // Get all cells an item occupies based on its AABB
  private getItemCells(bounds: ItemBounds): CellKey[] | null {
    const { minX, maxX, minZ, maxZ } = bounds

    const [minCx, minCz] = this.posToCell(minX, minZ)
    const [maxCx, maxCz] = this.posToCell(maxX, maxZ)

    if (
      (maxCx - minCx + 1) * (maxCz - minCz + 1) > MAX_CELLS ||
      ![minCx, minCz, maxCx, maxCz].every(Number.isSafeInteger)
    )
      return null
    const keys: CellKey[] = []
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cz = minCz; cz <= maxCz; cz++) {
        keys.push(this.cellKey(cx, cz))
      }
    }
    return keys
  }

  // Register an item
  insert(
    itemId: string,
    position: [number, number, number],
    dimensions: [number, number, number],
    rotation: [number, number, number],
  ) {
    const bounds = this.getAABB(position, dimensions, rotation)
    const cellKeys = this.getItemCells(bounds)

    this.remove(itemId)
    this.itemBounds.set(itemId, bounds)
    if (!cellKeys) {
      this.oversized.add(itemId)
      return
    }
    this.itemCells.set(itemId, new Set(cellKeys))

    for (const key of cellKeys) {
      if (!this.cells.has(key)) {
        this.cells.set(key, { itemIds: new Set() })
      }
      this.cells.get(key)?.itemIds.add(itemId)
    }
  }

  // Remove an item
  remove(itemId: string) {
    this.oversized.delete(itemId)
    this.itemBounds.delete(itemId)
    const cellKeys = this.itemCells.get(itemId)
    if (!cellKeys) return

    for (const key of cellKeys) {
      const cell = this.cells.get(key)
      if (cell) {
        cell.itemIds.delete(itemId)
        if (cell.itemIds.size === 0) {
          this.cells.delete(key)
        }
      }
    }
    this.itemCells.delete(itemId)
  }

  // Update = remove + insert
  update(
    itemId: string,
    position: [number, number, number],
    dimensions: [number, number, number],
    rotation: [number, number, number],
  ) {
    this.remove(itemId)
    this.insert(itemId, position, dimensions, rotation)
  }

  // Query: is this placement valid?
  // Uses cells as broad-phase, then checks actual AABB overlap (narrow-phase)
  // to avoid false positives when adjacent items share a cell but don't overlap.
  canPlace(
    position: [number, number, number],
    dimensions: [number, number, number],
    rotation: [number, number, number],
    ignoreIds: string[] = [],
  ): { valid: boolean; conflictIds: string[] } {
    const bounds = this.getAABB(position, dimensions, rotation)
    const cellKeys = this.getItemCells(bounds)
    const ignoreSet = new Set(ignoreIds)

    // Broad phase: collect candidate items from overlapping cells
    const candidates = new Set<string>()
    for (const id of cellKeys ? this.oversized : this.itemBounds.keys())
      if (!ignoreSet.has(id)) candidates.add(id)
    for (const key of cellKeys ?? []) {
      const cell = this.cells.get(key)
      if (cell) {
        for (const id of cell.itemIds) {
          if (!ignoreSet.has(id)) {
            candidates.add(id)
          }
        }
      }
    }

    // Narrow phase: check actual AABB overlap
    // Items that merely touch (share an edge) are allowed; only true overlap conflicts.
    const EPSILON = 1e-4 // tolerance to allow touching
    const conflicts: string[] = []
    for (const id of candidates) {
      const other = this.itemBounds.get(id)
      if (!other) continue
      if (
        bounds.minX < other.maxX - EPSILON &&
        bounds.maxX > other.minX + EPSILON &&
        bounds.minZ < other.maxZ - EPSILON &&
        bounds.maxZ > other.minZ + EPSILON
      ) {
        conflicts.push(id)
      }
    }

    return {
      valid: conflicts.length === 0,
      conflictIds: conflicts,
    }
  }

  // Query: get all items near a point (for snapping, selection, etc.)
  queryRadius(x: number, z: number, radius: number): string[] {
    const cellRadius = Math.ceil(radius / this.config.cellSize)
    const [cx, cz] = this.posToCell(x, z)
    const found = new Set<string>()

    const large = (cellRadius * 2 + 1) ** 2 > MAX_CELLS
    for (const id of large ? this.itemBounds.keys() : this.oversized) {
      const bounds = this.itemBounds.get(id)!
      const [x0, z0] = this.posToCell(bounds.minX, bounds.minZ)
      const [x1, z1] = this.posToCell(bounds.maxX, bounds.maxZ)
      if (
        x0 <= cx + cellRadius &&
        z0 <= cz + cellRadius &&
        x1 >= cx - cellRadius &&
        z1 >= cz - cellRadius
      )
        found.add(id)
    }
    if (large) return [...found]
    for (let dx = -cellRadius; dx <= cellRadius; dx++) {
      for (let dz = -cellRadius; dz <= cellRadius; dz++) {
        const cell = this.cells.get(this.cellKey(cx + dx, cz + dz))
        if (cell) {
          for (const id of cell.itemIds) {
            found.add(id)
          }
        }
      }
    }
    return [...found]
  }

  getItemCount(): number {
    return this.itemBounds.size
  }
}
