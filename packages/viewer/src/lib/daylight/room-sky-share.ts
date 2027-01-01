import { MathUtils } from 'three'
import type { Portal, Room } from './rooms'
import type { DaylightLinks, DaylightSpaces } from './vertical-daylight'

/** Glazing-to-floor ratio at which an enclosed room reaches full indoor sky visibility (1.0). */
const FULL_SKY_GLAZING_RATIO = 0.12
/** Minimum non-zero sky visibility for a room that does have at least one exterior daylight portal. */
const MIN_DAYLIT_SKY_VISIBILITY = 0.25

/** What a portal lets in from outside, in m²: a door as far as it is open. */
export const portalArea = ({ kind, width, height, gain }: Portal) =>
  kind === 1 ? 0 : width * height * (kind === 2 ? gain : 1)

/**
 * Sets how much of the sky each room gets: the ways in for daylight of its open-plan group, shared
 * with the spaces it opens to. `above` is what a room sees of the sky through a roofless storey.
 */
export function shareSkyArea(
  rooms: readonly Room[],
  spaces: DaylightSpaces,
  above: DaylightLinks['sky'],
) {
  const own = spaces.pool(
    rooms.map((r, i) => r.portals.reduce((sum, p) => sum + portalArea(p), 0) + (above.get(i) ?? 0)),
  )
  const shared = spaces.share(own)
  rooms.forEach((r, i) => {
    const space = spaces.of[i]!
    r.skyArea = shared[space]!
    if (!r.enclosed) {
      r.skyVisibility = 1
      return
    }
    const lit = own[space]! > 1e-4
    const area = Math.max(own[space]!, shared[space]!)
    r.skyVisibility = MathUtils.clamp(
      area / Math.max(spaces.area[space]!, 4) / FULL_SKY_GLAZING_RATIO,
      // Light from another space alone fades out with the opening it comes through.
      lit ? MIN_DAYLIT_SKY_VISIBILITY : 0,
      1,
    )
    if (area <= 1e-4) r.skyVisibility = 0
  })
}
