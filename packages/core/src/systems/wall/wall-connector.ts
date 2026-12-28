import { canonical } from '../../geometry/hash'
import type { JsonValue } from '../../geometry/types'
import { sha256 } from '../../runtime/ids'
import type { WallNode } from '../../schema'

// A connecting wall is one a move puts in where a corner stays behind. It carries a digest of
// itself as it was made: the only proof that nobody drew it, and that nobody changed it since.

/** Where a wall stands and what the scene works out for it, whoever moves what is round it. */
const WORKED_OUT = new Set([
  'parentId',
  'containedIn',
  'supportSlabId',
  'supportedBy',
  'start',
  'end',
  'links',
  'children',
  'frontSide',
  'backSide',
  'connector',
])

/** All a person can change on a wall, its name and metadata included, and its id: a copy is not it. */
function digest(wall: WallNode): string {
  const record: Record<string, unknown> = Object.fromEntries(
    Object.entries(wall).filter(([key]) => !WORKED_OUT.has(key)),
  )
  // Tied to a storey, it is as tall as that and the floor under it make it.
  if (wall.top) delete record.height
  for (const key of ['base', 'top'] as const)
    if (wall[key]) record[key] = { ...wall[key], value: undefined }
  const bytes = sha256(canonical(JSON.parse(JSON.stringify(record)) as JsonValue))
  return Array.from(bytes.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export const asConnector = (wall: WallNode): WallNode => ({ ...wall, connector: digest(wall) })

/** Whether a move made this wall and it is still exactly as it was made. */
export const isConnectorAsMade = (wall: WallNode): boolean =>
  !!wall.connector && wall.connector === digest(wall)
