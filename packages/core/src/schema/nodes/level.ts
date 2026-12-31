import dedent from 'dedent'
import { z } from 'zod'
import type { ProceduralItemNode } from '../../procedural-items/node'
import { BaseNode, nodeType, objectId } from '../base'
import type { BeamNode } from './beam'
import type { BlockNode } from './block'
import type { CeilingNode } from './ceiling'
import type { ColumnNode } from './column'
import type { ConstructionDimensionNode } from './construction-dimension'
import type { DuctFittingNode } from './duct-fitting'
import type { DuctSegmentNode } from './duct-segment'
import type { DuctTerminalNode } from './duct-terminal'
import type { FenceNode } from './fence'
import type { FloorOpeningNode } from './floor-opening'
import type { GuideNode } from './guide'
import type { HvacEquipmentNode } from './hvac-equipment'
import type { ImportedMeshNode } from './imported-mesh'
import type { ItemNode } from './item'
import type { LinesetNode } from './lineset'
import type { LiquidLineNode } from './liquid-line'
import type { MeasurementNode } from './measurement'
import type { PipeFittingNode } from './pipe-fitting'
import type { PipeSegmentNode } from './pipe-segment'
import type { PipeTrapNode } from './pipe-trap'
import type { RoofNode } from './roof'
import type { ScanNode } from './scan'
import type { SeparatorNode } from './separator'
import type { ShelfNode } from './shelf'
import type { SlabNode } from './slab'
import type { SpawnNode } from './spawn'
import type { StairNode } from './stair'
import type { StructuralGridNode } from './structural-grid'
import type { WallNode } from './wall'
import type { ZoneNode } from './zone'

type CoreLevelChildId =
  | WallNode['id']
  | SeparatorNode['id']
  | FloorOpeningNode['id']
  | FenceNode['id']
  | ColumnNode['id']
  | BeamNode['id']
  | ConstructionDimensionNode['id']
  | BlockNode['id']
  | StructuralGridNode['id']
  | ItemNode['id']
  | ProceduralItemNode['id']
  | ImportedMeshNode['id']
  | ZoneNode['id']
  | SlabNode['id']
  | CeilingNode['id']
  | RoofNode['id']
  | StairNode['id']
  | ScanNode['id']
  | GuideNode['id']
  | MeasurementNode['id']
  | SpawnNode['id']
  | ShelfNode['id']
  | DuctSegmentNode['id']
  | DuctFittingNode['id']
  | DuctTerminalNode['id']
  | HvacEquipmentNode['id']
  | LinesetNode['id']
  | LiquidLineNode['id']
  | PipeSegmentNode['id']
  | PipeFittingNode['id']
  | PipeTrapNode['id']

const LevelChildId = z.string().transform((id) => id as CoreLevelChildId)

export const DEFAULT_LEVEL_BASE_ELEVATION = 0

export function normalizeLevelBaseElevation(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_LEVEL_BASE_ELEVATION
}

// The public editor stores a reference. Keep one authoritative id here so
// copying or remapping a linked storey cannot leave a second, stale target.
export function normalizeLevelLink(value: unknown) {
  if (!value || typeof value !== 'object' || !('prototype' in value)) return value
  const { prototype, ...link } = value
  if (
    !prototype ||
    typeof prototype !== 'object' ||
    !('target' in prototype) ||
    typeof prototype.target !== 'string' ||
    !prototype.target
  )
    return value
  return { ...link, prototypeLevelId: prototype.target }
}

export const LevelInstanceOf = z.preprocess(
  normalizeLevelLink,
  z.object({
    prototypeLevelId: z.string(),
    rotationDeg: z.number().finite().default(0),
    mirrorAxis: z.enum(['none', 'x', 'z']).default('none'),
  }),
)
export type LevelInstanceOf = z.infer<typeof LevelInstanceOf>

export const LevelNode = BaseNode.extend({
  id: objectId('level'),
  type: nodeType('level'),
  // The node registry owns child-kind validity. Persisted level relationships
  // must also admit IDs minted by plugins that core cannot enumerate.
  children: z.array(LevelChildId).default([]),
  // Specific props
  level: z.number().default(0),
  baseElevation: z
    .number()
    .default(DEFAULT_LEVEL_BASE_ELEVATION)
    .describe("Additive Y offset in meters applied above this level's computed stack position."),
  /**
   * Stored storey height in meters (floor-to-floor). No zod default on
   * purpose: absence marks unmigrated legacy data and gates the load-time
   * migration; a schema default would materialize silently through .parse().
   */
  height: z.number().optional(),
  instanceOf: LevelInstanceOf.optional(),
}).describe(
  dedent`
  Level node - used to represent a level in the building
  - children: array of architectural, equipment, and MEP distribution nodes
  - level: level number
  - baseElevation: additive Y offset in meters above the computed stack position
  - height: storey height in meters (floor-to-floor); absent only on unmigrated legacy data
  - instanceOf: optional linked-level prototype reference (prototypeLevelId, rotationDeg, mirrorAxis)
  `,
)

export type LevelNode = z.infer<typeof LevelNode>
