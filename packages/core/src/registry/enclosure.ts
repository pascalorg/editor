import type { AnyNode, CeilingNode, SlabNode } from '../schema'
import { capabilityOf, kindsWith, perRegistry } from './registry'

type Ring = readonly [x: number, z: number][]

/**
 * What a node is in the shell of its storey, in the plan of its level. The viewer adds these up to
 * know what can be seen from outside; the node says nothing of cameras.
 */
export type EnclosureContribution =
  | {
      /** It closes the storey it is in from above. */
      part: 'ceiling'
      polygon: Ring
      holes: Ring[]
      /** What it is built as when nothing shows through it, or null. */
      plate: CeilingNode | null
    }
  | {
      /** It is walked on, and covers the storey below. */
      part: 'floor'
      polygon: Ring
      holes: Ring[]
      opaque: boolean
      /** The slab it is built as when nothing shows through it, or null. */
      plate: SlabNode | null
    }
  | {
      part: 'room'
      polygon: Ring
      holes: Ring[]
      /** Outdoors, or open to it: what stands in it is seen from outside. */
      open: boolean
      /** Its floor covers the storey below. */
      floored: boolean
    }
  | {
      /** A side of the storey. */
      part: 'boundary'
      /** False with a room on each side. */
      exterior: boolean
      /** Seen through whatever its height is. */
      open: boolean
      /** Metres. Left out, it reaches the top of its storey. */
      height?: number
    }
  | {
      /** A way through the boundary that holds it. */
      part: 'opening'
      /** Seen through as it stands now. */
      open: boolean
    }
  | {
      /** It covers every storey below it. A face of a roof declares `roofs` instead. */
      part: 'roof'
      /** In its own frame. Null when it does not say how far it reaches, unless its faces do. */
      polygon: Ring | null
      holes: Ring[]
    }

/** See `Capabilities.encloses`. Null when this node is no part of the shell. */
export type EnclosesCapability = (
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
) => EnclosureContribution | null

/**
 * What `node` is in the shell of its storey. Read by kind: a wall of an open class still stands
 * between a room and the outside, whatever builds it.
 */
export function enclosureOf(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): EnclosureContribution | null {
  return enclosesOf(node.type)?.(node, nodes) ?? null
}

const enclosers = perRegistry(
  () =>
    new Map(
      kindsWith('encloses', Boolean).map((type) => [type, capabilityOf({ type }, 'encloses')!]),
    ),
)

/** The kind's own answer, for a reader that has nodes to skip before it asks. */
export function enclosesOf(kind: string): EnclosesCapability | undefined {
  return enclosers().get(kind)
}

/** The kinds that declare `furnishes`. */
export const furnishingKinds: () => ReadonlySet<string> = perRegistry(
  () => new Set(kindsWith('furnishes', Boolean)),
)
