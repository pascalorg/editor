import type { Windshield } from './windshield-rain'

// The generic node types do not follow graphs of this size.
type N = any

/**
 * Whether a point of the car's frame is in its cabin: under its glass, between its doors. The bonnet,
 * where rain does land, is ahead of the glass. `pane` is the height and z of the cowl, the slope of
 * the glass, and how much further back that is for each metre squared off its middle.
 */
export const inCabin = (at: N, pane: N): N => {
  const cowl = pane.y.add(at.x.mul(at.x).mul(pane.w)).toVar()
  const glass = at.z.sub(cowl).mul(pane.z).add(pane.x).min(1.22)
  const width = at.y.sub(0.7).max(0).mul(-0.45).add(0.92)
  const within = at.y.lessThan(glass).and(at.x.abs().lessThan(width))
  return within.and(at.z.greaterThan(cowl)).and(at.z.lessThan(1))
}
export const cabinPane = ({ cowl, rake, wrap }: Windshield) =>
  [cowl.y, cowl.z, Math.tan(rake), wrap / cowl.halfWidth ** 2] as const
