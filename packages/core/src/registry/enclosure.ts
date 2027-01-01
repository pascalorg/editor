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
      /**
       * Closed all round, for certain. This and the rest are proofs: one left out is not assumed,
       * and what stands in the room is drawn more often.
       */
      enclosed?: boolean
      /** It is outdoors itself, not a room indoors that is open to it. */
      outdoors?: boolean
      /** It was meant to be open to what is round it, as a lobby or a gallery is. */
      openPlan?: boolean
      /** Nothing is underfoot, and no slab may be taken for its floor. */
      overVoid?: boolean
      /** It has a ceiling of its own. */
      ceiled?: boolean
      /** The ids of the walls round it. */
      walls?: readonly string[]
      /** Its outline is only worth the walls it was found from. */
      fromWalls?: boolean
      /** Part of its edge is a line with nothing standing on it. */
      parted?: boolean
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
      /**
       * Portal kind when the host boundary has a specialized closure proof (`'glass'` or `'door'`).
       * Left out, an open contribution emits a conservative `'opening'` aperture.
       */
      portal?: 'glass' | 'door'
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

/**
 * What a piece of furniture is, for a viewer that may leave it out of a draw. It holds facts and no
 * distance: the viewer decides from how far each may go. One left out is not assumed, and the piece
 * is drawn more often.
 */
export type Furnishing = {
  /** Width, height and depth in metres, as it stands. */
  size?: readonly [width: number, height: number, depth: number]
  /** Metres. The longest side of all it draws, when that can pass its `size`. */
  extent?: number
  /** It belongs indoors. Otherwise only a role in its metadata can say so. */
  indoor?: boolean
  /** It rests on the floor of its storey, which hides it from below. */
  onFloor?: boolean
  /** An ordinary piece that stays where it stands, so a walk through the rooms may leave it out. */
  still?: boolean
  /** Small enough not to be missed from afar: a `decor` through glass too, a `clutter` never. */
  prop?: 'decor' | 'clutter'
  /** Someone can work it. */
  interactive?: boolean
  /** A part of it can move by itself. */
  animated?: boolean
  /** It hangs on what holds it. */
  hung?: boolean
}

/** See `Capabilities.furnishes`. `true` says no more of a piece than that it belongs indoors. */
export type FurnishesCapability = true | ((node: AnyNode) => Furnishing)

const furnishers = perRegistry(
  () =>
    new Map(
      kindsWith('furnishes', Boolean).map((type) => [type, capabilityOf({ type }, 'furnishes')!]),
    ),
)

const INDOORS: Furnishing = { indoor: true }

/** What `node` says of itself as furniture. Undefined when its kind declares no `furnishes`. */
export function furnishingOf(node: AnyNode): Furnishing | undefined {
  const furnishes = furnishers().get(node.type)
  return typeof furnishes === 'function' ? furnishes(node) : furnishes && INDOORS
}

/** The kinds that declare `furnishes`. */
export const furnishingKinds: () => ReadonlySet<string> = perRegistry(
  () => new Set(kindsWith('furnishes', Boolean)),
)

/**
 * How edits and dirty state on a kind interact with enclosed indoor daylight room probes:
 * - `'ignore'`: exterior, landscape, or reference kind that never invalidates indoor room probes.
 * - `'exterior-build'`: exterior kind whose async geometry builds pause probe capture while dirty
 *   without resetting indoor rooms.
 */
export type RoomProbeParticipation = 'ignore' | 'exterior-build'

const roomProbeRoles = perRegistry(
  () =>
    new Map(
      kindsWith('roomProbes', Boolean).map((type) => [type, capabilityOf({ type }, 'roomProbes')!]),
    ),
)

/** How `kind` participates in indoor room probes, or `undefined` for ordinary indoor kinds. */
export function roomProbeParticipationOf(kind: string): RoomProbeParticipation | undefined {
  return roomProbeRoles().get(kind)
}
