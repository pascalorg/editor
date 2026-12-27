/**
 * What a point looks like, in both views: the round control of a corner, an end or a point that
 * may be added. 3D draws it by these pixels (`handles/point-control.tsx`), the plan by the same
 * proportions (`renderers/plan-point.tsx`). To change the look, change it here.
 */

/** The accent of every handle, and what it turns to under the pointer. */
export const HANDLE_COLOR = '#8381ed'
export const HANDLE_HOVER_COLOR = '#a5b4fc'

export const POINT_LOOK = {
  light: '#ffffff',
  rest: 6.5,
  hover: 8.5,
  held: 8,
  /** A point that may be added, or an outline that is not being edited: smaller and quieter. */
  quiet: 4,
  quietOpacity: 0.8,
  /** The accent line around the light body, and the light one that keeps it apart from the scene. */
  line: 1.75,
  rim: 1,
  /** The accent dot in the middle. */
  middle: 2.4,
  shadow: 4,
  shadowOpacity: 0.3,
  /** How much is left of it behind what stands in front. */
  behind: 0.45,
} as const
