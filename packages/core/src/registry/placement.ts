import type { Surface, SurfaceFacing, SurfaceNeed } from '../intent/host-surfaces'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { AlignmentGuide } from '../services/alignment'
import type { JoinPointer } from '../services/joins'
import type { RoofFootprintTarget } from '../systems/roof/roof-footprint'
import type { PlacementEditPlan } from './placement-edit-plan'

type Nodes = Readonly<Record<string, AnyNode>>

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
  source: 'polygon' | 'rectangle' | 'room' | 'arc' | 'line' | 'curve'
  /** The corners of a ring; the points from first to last of an `open` run. */
  polygon: readonly (readonly [number, number])[]
  open?: boolean
  /** Set for a line of a storey: its ends join what they land on, or it stands on what it starts on. */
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

/** Why it cannot stay there; with `alt`, Alt puts it there all the same. */
export type Refusal = { reason: string; alt?: boolean }

/** Where a node has come down, for its kind to fit it there. */
export type FitContext<N = AnyNode> = {
  /** What it is on: the host pointed at, or who owns the ground there. */
  host: AnyNode
  /** The surface of `host`; undefined on bare ground, and with its back to a wall. */
  surface?: Surface
  /** The way what holds it faces: that surface, or a port it is joined to; undefined on the ground. */
  facing?: SurfaceFacing
  /** The pointer, in the host's frame. */
  point: [number, number, number]
  /** Where that is on the surface, held to the grid; undefined off a surface. */
  at?: { u: number; v: number }
  /** The side of the host the pointer is on; undefined while it keeps the one it has. */
  side?: 'front' | 'back'
  nodes: Nodes
  /** The node before it was put there. */
  from: N
  /** Nothing is to take it off the pointer. */
  free: boolean
  /** The grid the pointer is held to; 0 while it is off or Alt lets go of it. */
  gridStep: number
  /** The height a copy is carried at while it is pointed at a run: where it goes if none takes it. */
  height?: number
  /** The pointer itself, in the parent's frame, and the node it points at. */
  pointer?: JoinPointer
  over?: string
  /** Applies the turns made with R while in hand; the node's own rotation has them. */
  turned: (yaw: number) => number
}

/** What a kind makes of the place: itself as it fits there, and what goes with it. */
export type Fitted<N = AnyNode> = {
  node: N
  refused?: Refusal
  /** What it lined up with, in place of the shared guides. */
  guides?: AlignmentGuide[]
  /** What fits itself to the place with the node: the flight of a stair at a deck's edge. */
  changes?: readonly { id: string; data: Partial<AnyNode> }[]
}

export type PlacementSurface = 'floor' | 'wall' | 'ceiling' | 'roof' | 'item'

/** What one key goes through while the kind is in hand: a patch of the node for each step. */
export type ToolChoice<N = AnyNode> = {
  key: string
  labels?: readonly string[]
  field?: string
  patches: readonly Partial<N>[]
  when?: Readonly<Record<string, unknown>>
}

/** A kind that is put down somewhere, as against one that is drawn. */
export type PlacedDefinition<N = AnyNode> = {
  family?: undefined
  /** The surfaces it goes on; one that depends on the node says so for the node. */
  goesOn: readonly SurfaceNeed[] | ((node: N) => readonly SurfaceNeed[])
  /** How it stands on a surface it is bound to: along its normal, as when absent, or upright. */
  pose?: 'normal' | 'vertical'
  /**
   * `back`: what stands on the floor stands with its back to an upright face. `run`: pointed at a
   * run, it goes there, for its kind to fit it in where the two can be joined.
   */
  snapTo?: readonly ('axis' | 'port' | 'back' | 'run')[]
  /**
   * The storey owns it, whatever it stands on; the host, or whoever owns the ground there, when
   * absent. What a building or a site owns says so in its `floorplanScope`.
   */
  parent?: 'level'
  /** What the tool starts a new one as, before the pointer is anywhere. */
  seed?: (node: N) => Partial<N>
  /** Fits it to where it came down, each time it moves there. */
  fit?: (node: N, at: FitContext<N>) => Fitted<N>
  /**
   * The nodes that come with a new one, in one edit, and whether it can be there at all. Of one
   * that stands already only the refusal counts.
   */
  plan?: (node: N, nodes: Nodes) => PlacementEditPlan<N> & { refused?: Refusal }
  /**
   * The storey a new one goes to from `levelId`, where it is put down, with what the building lacks
   * for that. One rule for what the tool makes and for a copy put down as new; one that names its
   * storeys already keeps them.
   */
  arrive?: (
    node: N,
    context: { nodes: Readonly<Record<string, AnyNode>>; levelId: string | null },
  ) => PlacementEditPlan<N>
}

type DrawnKind<N, Plan = PlacementEditPlan<N>> = {
  /** The placement's pure edit plan, shared by preview, validation and commit. */
  create?: (node: N, nodes: Nodes, outline?: DrawnOutline) => Plan
  validate?: (node: N, nodes: Nodes) => string | null
  placedFields?: (
    node: N,
    context?: {
      nodes: Nodes
      supportElevation: number | null
      /** What the storey itself stands on there: `supportElevation` where nothing is built on it. */
      storeyElevation?: number | null
    },
  ) => Partial<N>
}

export type PlacementDefinition<N = AnyNode> =
  | PlacedDefinition<N>
  | (DrawnKind<N> & {
      family: 'draw-along-path'
      options: {
        ends: 'free' | 'ports'
        vertical: boolean
        closable: boolean
        single: boolean
      }
    })
  | (DrawnKind<N, DrawingPlan<N>> & {
      family: 'draw-area'
      options: { holes: boolean; elevation: 'level' | 'ceiling' | 'ground' }
    })

/** Why a node cannot be as it stands; null when it can. */
export function placementRefusal(
  placement: PlacementDefinition | undefined,
  node: AnyNode,
  nodes: Nodes,
): string | null {
  if (!placement) return null
  if (!placement.family) return placement.plan?.(node, nodes).refused?.reason ?? null
  return placement.validate?.(node, nodes) ?? null
}

/** What a kind goes on, for this node; empty for a kind that is drawn. */
export function placementNeeds(
  placement: PlacementDefinition | undefined,
  node: AnyNode,
): readonly SurfaceNeed[] {
  if (!placement || placement.family) return []
  return typeof placement.goesOn === 'function' ? placement.goesOn(node) : placement.goesOn
}

/** Identity fields let a type choice reset other options without losing its current index. */
export function placementChoiceIndex(choice: ToolChoice, node: Record<string, unknown>): number {
  return choice.patches.findIndex((patch) =>
    Object.entries(patch)
      .filter(([field]) => !choice.field || field === choice.field)
      .every(
        ([field, value]) =>
          JSON.stringify((node as Record<string, unknown>)[field]) === JSON.stringify(value),
      ),
  )
}
