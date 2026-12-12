import type { AnyNode } from '../schema/types'

export type PlacementSurface = 'floor' | 'wall' | 'ceiling' | 'roof' | 'item'
export type PlacementDefinition<N = AnyNode> = (
  | {
      family: 'place-on-surface'
      options: {
        surfaces: readonly PlacementSurface[]
        pose: 'normal' | 'vertical'
        snapTo?: readonly ('axis' | 'port' | 'ridge' | 'eave')[]
        parent: 'level' | 'building' | 'site' | 'host'
      }
    }
  | {
      family: 'draw-along-path'
      options: { ends: 'free' | 'ports'; vertical: boolean; closable: boolean; single: boolean }
    }
  | {
      family: 'draw-area'
      options: { holes: boolean; elevation: 'level' | 'ceiling' | 'ground' }
    }
  | {
      family: 'hosted-opening'
      options: {
        hosts: readonly ('wall' | 'roof' | 'fence')[]
        vertical: 'free' | 'bottom'
      }
    }
) & {
  /** A kind's host-chart placement, after family snapping; null uses the default solver. */
  placeOnHost?: (
    node: N,
    context: {
      host: AnyNode
      point: [number, number, number]
      side?: 'front' | 'back'
      nodes: Readonly<Record<string, AnyNode>>
      free: boolean
    },
  ) => { node: N & AnyNode; valid: boolean } | null
  ready?: () => boolean
  feature?: (node: N) => string | undefined
  surface?: (node: N) => PlacementSurface | undefined
  offset?: (node: N, moving: boolean) => number
  position?: (node: N, point: [number, number, number]) => Partial<N>
  /** Pure authored-node preparation, shared by preview and commit. */
  create?: (
    node: N,
    nodes: Readonly<Record<string, AnyNode>>,
  ) => {
    node: N & AnyNode
    remove?: readonly string[]
  }
  validate?: (node: N, nodes: Readonly<Record<string, AnyNode>>) => string | null
  choices?: readonly {
    key: 'O' | 'L'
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
      host?: AnyNode
      side?: 'front' | 'back'
      moving?: boolean
      flipped?: boolean
      point?: [number, number, number]
    },
  ) => Partial<N>
  clamp?: (
    node: N,
    host: AnyNode,
    position: [number, number, number],
    nodes: Readonly<Record<string, AnyNode>>,
    feature?: string,
  ) => { position: [number, number, number]; valid: boolean; patch?: Partial<N> }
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
