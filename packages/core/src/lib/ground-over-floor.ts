import { groundOverPart } from './ground-over-part'
import type { Ring } from './polygon-boolean'
import { area } from './polygon-boolean'
import type { TerrainField } from './terrain-field'
import { SITE_DATUM_Y } from './terrain-support-query'

/** A part that lacks less than this share of the outline is the whole of it, but for the clipper. */
const WHOLE = 1 - 1e-6

/**
 * Where the ground of a Site is open over a floor dug into it: the part of `outline`, in the plan of
 * the Site, over which the ground stands higher than `floorY`. All of it under ground that is higher
 * everywhere, none for a floor that stands over the ground, and on a slope what lies under it. `field`
 * is the ground of that Site, null where it is level at the datum.
 *
 * The one answer for all who open the ground over a pit: the page, an export, a walk of either.
 */
export function groundOverFloor(outline: Ring, floorY: number, field: TerrainField | null): Ring[] {
  if (outline.length < 3) return []
  if (!field) return floorY < SITE_DATUM_Y ? [outline] : []
  const parts = groundOverPart(outline, field, floorY)
  const covered = parts.reduce((sum, outer) => sum + area([{ outer, holes: [] }]), 0)
  return covered >= area([{ outer: outline, holes: [] }]) * WHOLE ? [outline] : parts
}
