import type { AnyNode } from '../schema/types'

/** A rectangle on a wall, wall-local metres: `left`/`right` along it, `bottom`/`top` up it. */
export type WallRect = { left: number; right: number; bottom: number; top: number }

/**
 * What a kind hosted in a wall cutout adds to the shared wall-opening checks (agent placement and
 * moves, the editor's clamp). Every member is optional and reads a draft: authored fields before
 * defaults, so a member must not assume a parsed node. A kind without one is its cutout alone.
 */
export type WallOpeningContribution<N = AnyNode> = {
  /**
   * How high above its bottom the opening needs the wall: its cutout, or more where a part
   * standing on the wall face over it reaches higher. Omitted: the cutout's height.
   */
  headroom?: (draft: Partial<N> & { width: number; height: number }) => number
  /**
   * The band a part outside the cutout takes on the wall face, wall-local, from the node's
   * `position`; null when it has none. It counts in overlap checks with the cutout.
   */
  faceBand?: (node: N) => WallRect | null
  /**
   * The leaf counts the draft's configuration can draw, the first being its default; undefined
   * when any count goes. `label` names the configuration in a refusal.
   */
  leafCounts?: (draft: Partial<N>) => { counts: readonly number[]; label: string } | undefined
  /**
   * The passage the opening leaves fully open, door-local metres from its position, reported when
   * an agent adds it; undefined when it is not reported for this node.
   */
  clearPassage?: (node: N) => { left: number; right: number } | undefined
}
