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

/**
 * Architectural exterior glazing role for daylight opening-glass treatment:
 * - `'facade'`: standard glazed wall/facade rules (named glass/frit slots).
 * - `'envelope'`: scripted/curtain-wall envelope rules (also matches smooth transparent glazing tints).
 */
export type ExteriorGlazingRole = 'facade' | 'envelope'

/** See `Capabilities.exteriorGlazing`. Returns `null` when this node carries no exterior glazing. */
export type ExteriorGlazingCapability =
  | ExteriorGlazingRole
  | ((node: AnyNode, nodes: Readonly<Record<string, AnyNode>>) => ExteriorGlazingRole | null)

const exteriorGlazers = perRegistry(
  () =>
    new Map(
      kindsWith('exteriorGlazing', Boolean).map((type) => [
        type,
        capabilityOf({ type }, 'exteriorGlazing')!,
      ]),
    ),
)

/** Exterior glazing role of a node, or `null` when it carries no exterior glazing. */
export function exteriorGlazingOf(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): ExteriorGlazingRole | null {
  const flag = (node.metadata as { exteriorGlazing?: unknown } | undefined)?.exteriorGlazing
  if (flag != null && flag !== true) return null
  const glazer = exteriorGlazers().get(node.type)
  if (glazer) return typeof glazer === 'function' ? glazer(node, nodes) : glazer
  return transversalSpanOf(node, nodes)?.unclippedRole === 'envelope' ? 'envelope' : null
}

/** The kinds that may contribute exterior glazing (explicitly or via an envelope transversal span). */
export const exteriorGlazingKinds: () => readonly string[] = perRegistry(() => [
  ...new Set([...kindsWith('exteriorGlazing', Boolean), ...transversalKinds()]),
])
