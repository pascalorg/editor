import type { AnyNode, AnyNodeId } from '../schema/types'
import type { AlignmentGuide } from '../services/alignment'
import type { RoofFootprintTarget } from '../systems/roof/roof-footprint'
import type { PlacementEditPlan } from './placement-edit-plan'

/** Where a joined run stands, taken once at its first click. */
export type DrawnRunBase = {
  /** Level-local height of the surface it starts on; null leaves it to the kind. */
  elevation: number | null
  supportSlabId: string | null
  /** The node whose top it stands on. */
  sourceNodeId: AnyNodeId | null
  /** It stands on that top all along, whatever the ground does. */
  flat: boolean
}

/**
 * What a drawing family drew, for a constructor that builds something other than the drawn
 * polygon or path: transient, in the plan of the draft's parent, never saved.
 */
export type DrawnOutline = {
  source: 'polygon' | 'rectangle' | 'room' | 'arc' | 'line'
  /** The corners of a ring; the points from first to last of an `open` run. */
  polygon: readonly (readonly [number, number])[]
  open?: boolean
  /** Set for a kind whose ends join what they land on. */
  run?: {
    /** How far an end reaches for what it joins. */
    joinRadius: number
    base: DrawnRunBase
    /** Highest surface pointed at by the last click, level-local. */
    cap: number | null
    /** What the same run placed before this. */
    placed: readonly string[]
  }
  /** R turned the form over the outline a quarter from its default direction. */
  turned: boolean
  /** The room whose boundary was picked. */
  room?: RoofFootprintTarget
  /** The curved wall whose arc was picked. */
  wallId?: string
}

/** A picked boundary can already own the object. Select it without a draft or a write. */
export type DrawingPlan<N = AnyNode> = PlacementEditPlan<N> | { selectExisting: string }

type PlacementConstructor<N, Plan = PlacementEditPlan<N>> = {
  /** The placement's pure edit plan, shared by preview, validation and commit. */
  create?: (node: N, nodes: Readonly<Record<string, AnyNode>>, outline?: DrawnOutline) => Plan
}

export type PlacementSurface = 'floor' | 'wall' | 'ceiling' | 'roof' | 'item'
export type PlacementDefinition<N = AnyNode> = (
  | (PlacementConstructor<N> &
      (
        | {
            family: 'place-on-surface'
            options: {
              surfaces: readonly PlacementSurface[]
              pose: 'normal' | 'vertical'
              snapTo?: readonly ('axis' | 'port' | 'ridge' | 'eave')[]
              parent: 'level' | 'building' | 'site' | 'host'
              /** What it is hung on at a height the plan does not give: a new one goes up in 3D. */
              hungIn3d?: 'wall'
            }
          }
        | {
            family: 'draw-along-path'
            options: {
              ends: 'free' | 'ports'
              vertical: boolean
              closable: boolean
              single: boolean
            }
          }
        | {
            family: 'hosted-opening'
            options: {
              hosts: readonly ('wall' | 'roof' | 'fence')[]
              vertical: 'free' | 'bottom'
            }
          }
      ))
  | (PlacementConstructor<N, DrawingPlan<N>> & {
      family: 'draw-area'
      options: { holes: boolean; elevation: 'level' | 'ceiling' | 'ground' }
    })
) & {
  /**
   * A kind's host-chart placement, after family snapping; null uses the default solver. On a
   * surface it says where the node comes to rest on `host` (the level itself on empty ground).
   */
  placeOnHost?: (
    node: N,
    context: {
      host: AnyNode
      point: [number, number, number]
      side?: 'front' | 'back'
      nodes: Readonly<Record<string, AnyNode>>
      free: boolean
      /** The grid the pointer is held to; 0 while it is off or Alt lets go of it. */
      gridStep: number
      /** Applies the turns made with R while in hand; the node's own rotation has them. */
      turned?: (yaw: number) => number
    },
  ) => {
    node: N & AnyNode
    valid: boolean
    /** Why it cannot stay here, unless Alt puts it there all the same. */
    blocked?: string | null
    /** What it lined up with, in place of the family's own guides. */
    guides?: AlignmentGuide[]
    /** What fits itself to the place with the node: the flight of a stair at a deck's edge. */
    changes?: readonly { id: string; data: Partial<AnyNode> }[]
  } | null
  /**
   * The storey a new one goes to from `levelId`, where it is put down, with what the building lacks
   * for that. One rule for what the tool makes and for a copy put down as new; one that names its
   * storeys already keeps them.
   */
  arrive?: (
    node: N,
    context: { nodes: Readonly<Record<string, AnyNode>>; levelId: string | null },
  ) => PlacementEditPlan<N>
  ready?: () => boolean
  feature?: (node: N) => string | undefined
  surface?: (node: N) => PlacementSurface | undefined
  offset?: (node: N, moving: boolean) => number
  position?: (node: N, point: [number, number, number]) => Partial<N>
  validate?: (node: N, nodes: Readonly<Record<string, AnyNode>>) => string | null
  choices?: readonly {
    key: string
    labels?: readonly string[]
    field?: string
    patches: readonly Partial<N>[]
    when?: Readonly<Record<string, unknown>>
  }[]
  placedFields?: (
    node: N,
    context?: {
      nodes: Readonly<Record<string, AnyNode>>
      supportElevation: number | null
      /** What the storey itself stands on there: `supportElevation` where nothing is built on it. */
      storeyElevation?: number | null
      host?: AnyNode
      side?: 'front' | 'back'
      moving?: boolean
      flipped?: boolean
      point?: [number, number, number]
    },
  ) => Partial<N>
  /** Holds an opening inside its host; null where the kind does not go on that host at all. */
  clamp?: (
    node: N,
    host: AnyNode,
    position: [number, number, number],
    nodes: Readonly<Record<string, AnyNode>>,
    feature?: string,
  ) => { position: [number, number, number]; valid: boolean; patch?: Partial<N> } | null
}

/** Identity fields let a type choice reset other options without losing its current index. */
export function placementChoiceIndex(
  choice: NonNullable<PlacementDefinition['choices']>[number],
  node: Record<string, unknown>,
): number {
  return choice.patches.findIndex((patch) =>
    Object.entries(patch)
      .filter(([field]) => !choice.field || field === choice.field)
      .every(
        ([field, value]) =>
          JSON.stringify((node as Record<string, unknown>)[field]) === JSON.stringify(value),
      ),
  )
}
