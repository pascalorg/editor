import { PlacementRow, PlacementTable } from '../schema/nodes/element'

const rowEdits = new WeakMap<object, { previous: WeakRef<PlacementTable>; index: number }>()

/** Defined only for a row replacement whose siblings and table header are shared. */
export function placementRowEdit(previous: unknown, next: unknown): number | undefined {
  if (!next || typeof next !== 'object') return undefined
  const edit = rowEdits.get(next)
  return edit && edit.previous.deref() === previous ? edit.index : undefined
}

const indexes = new WeakMap<PlacementTable['rows'], ReadonlyMap<string, number>>()
const validated = new WeakSet<PlacementTable>()
const validRows = new WeakSet<PlacementRow>()
const immutableRows = new WeakSet<PlacementTable['rows']>()
function frozenRows(rows: PlacementTable['rows']): boolean {
  if (immutableRows.has(rows)) return true
  if (!Object.isFrozen(rows) || !rows.every((row) => Object.isFrozen(row))) return false
  immutableRows.add(rows)
  return true
}
function frozenTable(table: PlacementTable): boolean {
  return Object.isFrozen(table) && frozenRows(table.rows)
}

/** Immutable tables share their address index across edits that preserve row identity. */
export function placementIndex(table: PlacementTable, id: string): number {
  let index = indexes.get(table.rows)
  if (!index) {
    index = new Map(table.rows.map((row, i) => [row.placementId, i]))
    if (frozenTable(table)) indexes.set(table.rows, index)
  }
  return index.get(id) ?? -1
}

export function validatePlacementTable(table: PlacementTable): void {
  for (const _ of preparePlacementTable(table)) {
    /* Drain synchronously at an edit boundary. */
  }
}

/** Load may prime validation/indexes incrementally without rejecting invalid stored content. */
export function* preparePlacementTable(table: PlacementTable): Generator<void> {
  if (validated.has(table)) return
  PlacementTable.shape.generator.parse(table.generator)
  if (!Array.isArray(table.rows)) throw new Error('Invalid placement rows')
  if (
    table.retainedOverrides !== undefined &&
    (!table.retainedOverrides ||
      typeof table.retainedOverrides !== 'object' ||
      Array.isArray(table.retainedOverrides))
  )
    throw new Error('Invalid retained placements')
  const ids = new Set<string>()
  const keys = new Set<string>()
  const check = (row: PlacementRow) => {
    if (!validRows.has(row)) {
      PlacementRow.parse(row)
      if (Object.isFrozen(row)) validRows.add(row)
    }
    if (ids.has(row.placementId)) throw new Error('Duplicate placementId or slotKey')
    ids.add(row.placementId)
  }
  const index = new Map<string, number>()
  for (const [i, row] of table.rows.entries()) {
    check(row)
    index.set(row.placementId, i)
    if (row.slotKey !== undefined) {
      if (keys.has(row.slotKey)) throw new Error('Duplicate placementId or slotKey')
      keys.add(row.slotKey)
    }
    yield
  }
  for (const [key, row] of Object.entries(table.retainedOverrides ?? {})) {
    check(row)
    if (row.slotKey !== key || keys.has(key)) throw new Error('Conflicting retained placement')
    PlacementTable.shape.retainedOverrides.unwrap().keyType.parse(key)
    yield
  }
  if (
    frozenTable(table) &&
    (!table.retainedOverrides ||
      (Object.isFrozen(table.retainedOverrides) &&
        Object.values(table.retainedOverrides).every((row) => Object.isFrozen(row))))
  ) {
    validated.add(table)
    indexes.set(table.rows, index)
  }
}

export function replacePlacementRow(
  table: PlacementTable,
  index: number,
  row: PlacementRow,
): PlacementTable {
  if (!Number.isInteger(index) || index < 0 || index >= table.rows.length)
    throw new Error(`Missing placement row: ${index}`)
  const previous = table.rows[index]!
  const rows = table.rows.slice()
  rows[index] = row
  const next = { ...table, rows }
  if (frozenTable(table) && Object.isFrozen(row)) {
    Object.freeze(rows)
    immutableRows.add(rows)
    Object.freeze(next)
  }
  if (!frozenTable(next)) return next
  rowEdits.set(next, { previous: new WeakRef(table), index })
  if (previous.placementId === row.placementId && previous.slotKey === row.slotKey) {
    const addressIndex = indexes.get(table.rows)
    if (addressIndex) indexes.set(rows, addressIndex)
    if (validated.has(table)) {
      PlacementRow.parse(row)
      if (Object.isFrozen(row)) validated.add(next)
    }
  }
  return next
}
