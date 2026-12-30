import type { AnyNode } from '../schema'
import { capabilityOf, kindsWith, perRegistry } from './registry'

/**
 * Vertical span and storey-presentation rules of a node that crosses multiple levels
 * (a multi-storey facade, shaft, or elevator). Coordinates are in the node's parent frame.
 */
export type TransversalSpan = {
  /** Bottom Y of the transversal span in its parent's frame (metres). */
  bottomY: number
  /** Top Y of the transversal span in its parent's frame (metres). */
  topY: number
  /** Un-sliced presentation in Exploded mode (`'whole'` stays visible; `'hidden'` hides until slices mount). */
  exploded: 'whole' | 'hidden'
  /** Whether `StoreyPresentation` may slice this node's meshes across storey bands. */
  sliceable: boolean
  /**
   * Optional visibility role for unclipped fallback when no `ClippingGroup` is mounted.
   * Omitted keeps unclipped nodes visible during cutaway/solo captures.
   */
  unclippedRole?: 'shaft' | 'structure' | 'envelope'
}

/** See `Capabilities.transversal`. Returns `null` when this node is not transversal. */
export type TransversalCapability = (
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
) => TransversalSpan | null

const transversals = perRegistry(
  () =>
    new Map(
      kindsWith('transversal', Boolean).map((type) => [
        type,
        capabilityOf({ type }, 'transversal')!,
      ]),
    ),
)

/** Vertical span and presentation rules of a transversal node, or `null` when not transversal. */
export function transversalSpanOf(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): TransversalSpan | null {
  return transversals().get(node.type)?.(node, nodes) ?? null
}

/** The kinds that declare `transversal`. */
export const transversalKinds: () => readonly string[] = perRegistry(() =>
  kindsWith('transversal', Boolean),
)
