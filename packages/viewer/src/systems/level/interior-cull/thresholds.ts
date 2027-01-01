/**
 * Distance (m) beyond which interior furniture/props on non-linked levels cull.
 * Distance selects candidates only. Glazing remains a portal at every distance.
 */
export const INTERIOR_CULL_ENTER_M = 54
/** Distance (m) below which culled interior props re-appear (11 m hysteresis). */
export const INTERIOR_CULL_EXIT_M = 43
/**
 * Minimum distance (m) from the camera to a level's enclosing hull box before any item on
 * that level may enter the distant candidate set.
 */
export const INTERIOR_CULL_HULL_ENTER_M = 48
/** Hysteresis exit threshold (m): no storey is empty behind a pane that still transmits. */
export const INTERIOR_CULL_HULL_EXIT_M = 40
/** Items exceeding this extent (m) on any axis are treated as exterior architecture and never culled. */
export const INTERIOR_CULL_MAX_EXTENT_M = 8
