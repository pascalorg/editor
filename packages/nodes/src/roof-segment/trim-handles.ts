import {
  getActiveRoofHeight,
  type CanonicalHandleDescriptor as HandleDescriptor,
  MIN_ROOF_SEGMENT_TRIM_SPAN,
  normalizeRoofSegmentTrim,
  type RoofSegmentNode,
  type RoofSegmentTrim,
} from '@pascal-app/core'

/** The handle group the inspector's Footprint row opens: only these arrows show while it is open. */
export const TRIM_GROUP = 'trim'

type Side = 'left' | 'right' | 'front' | 'back'
type Corner = 'frontLeft' | 'frontRight' | 'backLeft' | 'backRight'
type CornerAxis = `${Corner}${'X' | 'Z'}`

const SIDES: Record<Side, { axis: 'x' | 'z'; inward: 1 | -1; opposite: Side }> = {
  left: { axis: 'x', inward: 1, opposite: 'right' },
  right: { axis: 'x', inward: -1, opposite: 'left' },
  front: { axis: 'z', inward: -1, opposite: 'back' },
  back: { axis: 'z', inward: 1, opposite: 'front' },
}
/** Each corner's cut reaches in from these two sides; the third corner is across the ridge line. */
const CORNERS: Record<Corner, { x: 'left' | 'right'; z: 'front' | 'back' }> = {
  frontLeft: { x: 'left', z: 'front' },
  frontRight: { x: 'right', z: 'front' },
  backLeft: { x: 'left', z: 'back' },
  backRight: { x: 'right', z: 'back' },
}
const acrossX: Record<Corner, Corner> = {
  frontLeft: 'frontRight',
  frontRight: 'frontLeft',
  backLeft: 'backRight',
  backRight: 'backLeft',
}
const acrossZ: Record<Corner, Corner> = {
  frontLeft: 'backLeft',
  frontRight: 'backRight',
  backLeft: 'frontLeft',
  backRight: 'frontRight',
}

const clamp = (value: number, max: number) => Math.max(0, Math.min(max, value))
const span = (node: RoofSegmentNode, axis: 'x' | 'z') => (axis === 'x' ? node.width : node.depth)

/** Where a side stands after its trim, in the segment's own plan. */
const sideLine = (node: RoofSegmentNode, trim: RoofSegmentTrim, side: Side) => {
  const { axis, inward } = SIDES[side]
  return -inward * (span(node, axis) / 2 - trim[side])
}

const kept = (node: RoofSegmentNode, trim: RoofSegmentTrim, axis: 'x' | 'z') =>
  Math.max(
    0,
    axis === 'x' ? node.width - trim.left - trim.right : node.depth - trim.front - trim.back,
  )

/** How far a corner's cut can run along one side before it meets the cut at the other end. */
function cornerRoom(
  node: RoofSegmentNode,
  trim: RoofSegmentTrim,
  corner: Corner,
  axis: 'X' | 'Z',
): number {
  const other = axis === 'X' ? trim[`${acrossX[corner]}X`] : trim[`${acrossZ[corner]}Z`]
  const length = kept(node, trim, axis === 'X' ? 'x' : 'z')
  return Math.max(0, length - MIN_ROOF_SEGMENT_TRIM_SPAN - other)
}

const normalized = (node: RoofSegmentNode, trim: RoofSegmentTrim) => ({
  trim: normalizeRoofSegmentTrim({ width: node.width, depth: node.depth, trim }),
})

/** The arrows stand over the roof, clear of its slopes. */
const handleY = (node: RoofSegmentNode) =>
  Math.max(0.45, node.wallHeight + getActiveRoofHeight(node) + 0.45)

function sideHandle(side: Side): HandleDescriptor<RoofSegmentNode> {
  const { axis, inward, opposite } = SIDES[side]
  return {
    kind: 'extent',
    latchGroup: TRIM_GROUP,
    axis,
    anchor: inward === 1 ? 'min' : 'max',
    min: 0,
    max: (node) =>
      Math.max(
        0,
        span(node, axis) - MIN_ROOF_SEGMENT_TRIM_SPAN - normalizeRoofSegmentTrim(node)[opposite],
      ),
    gridSnap: true,
    magneticSnap: (_node, value) => value,
    currentValue: (node) => normalizeRoofSegmentTrim(node)[side],
    apply: (node, value) =>
      normalized(node, { ...normalizeRoofSegmentTrim(node), [side]: Math.max(0, value) }),
    placement: {
      position: (node) => {
        const trim = normalizeRoofSegmentTrim(node)
        const across =
          axis === 'x'
            ? (sideLine(node, trim, 'front') + sideLine(node, trim, 'back')) / 2
            : (sideLine(node, trim, 'left') + sideLine(node, trim, 'right')) / 2
        const at = sideLine(node, trim, side)
        return axis === 'x' ? [at, handleY(node), across] : [across, handleY(node), at]
      },
      rotationY: () => (inward === 1 ? 0 : Math.PI),
    },
  }
}

/** The corner's own cut: both its legs grow by as much, as the cut moves straight in. */
function cornerHandle(corner: Corner): HandleDescriptor<RoofSegmentNode> {
  const { x, z } = CORNERS[corner]
  const inX = SIDES[x].inward
  const inZ = SIDES[z].inward
  // A leg grows √2 for each metre the cut moves in at 45°.
  const legs = (depth: number) => depth * Math.SQRT2
  const depthOf = (trim: RoofSegmentTrim) =>
    Math.min(trim[`${corner}X`], trim[`${corner}Z`]) / Math.SQRT2
  return {
    kind: 'extent',
    latchGroup: TRIM_GROUP,
    axis: 'x',
    anchor: 'min',
    dragAxis: () => [inX, 0, inZ],
    min: 0,
    reset: 0,
    magneticSnap: (_node, value) => value,
    currentValue: (node) => depthOf(normalizeRoofSegmentTrim(node)),
    apply: (node, value) => {
      const trim = normalizeRoofSegmentTrim(node)
      const grown = legs(value - depthOf(trim))
      const legX = clamp(trim[`${corner}X`] + grown, cornerRoom(node, trim, corner, 'X'))
      const legZ = clamp(trim[`${corner}Z`] + grown, cornerRoom(node, trim, corner, 'Z'))
      // A cut with one leg is none: the corner is whole again.
      const cut = legX > 0 && legZ > 0
      return normalized(node, {
        ...trim,
        [`${corner}X`]: cut ? legX : 0,
        [`${corner}Z`]: cut ? legZ : 0,
        [corner]: cut ? Math.min(legX, legZ) : 0,
      })
    },
    placement: {
      position: (node) => {
        const trim = normalizeRoofSegmentTrim(node)
        return [
          sideLine(node, trim, x) + (inX * trim[`${corner}X`]) / 2,
          handleY(node),
          sideLine(node, trim, z) + (inZ * trim[`${corner}Z`]) / 2,
        ]
      },
      rotation: () => [0, Math.atan2(-inZ, inX), 0],
    },
  }
}

/** One leg of a corner's cut on its own, once the corner has one. */
function legHandle(corner: Corner, leg: 'X' | 'Z'): HandleDescriptor<RoofSegmentNode> {
  const { x, z } = CORNERS[corner]
  const { inward } = SIDES[leg === 'X' ? x : z]
  const key: CornerAxis = `${corner}${leg}`
  const other: CornerAxis = `${corner}${leg === 'X' ? 'Z' : 'X'}`
  return {
    kind: 'extent',
    latchGroup: TRIM_GROUP,
    axis: leg === 'X' ? 'x' : 'z',
    anchor: inward === 1 ? 'min' : 'max',
    min: 0,
    max: (node) => cornerRoom(node, normalizeRoofSegmentTrim(node), corner, leg),
    reset: 0,
    gridSnap: true,
    magneticSnap: (_node, value) => value,
    visible: (node) => normalizeRoofSegmentTrim(node)[corner] > 0,
    currentValue: (node) => normalizeRoofSegmentTrim(node)[key],
    apply: (node, value) => {
      const trim = normalizeRoofSegmentTrim(node)
      const next = Math.max(0, value)
      return normalized(node, {
        ...trim,
        [key]: next,
        [other]: next > 0 ? trim[other] : 0,
        [corner]: Math.min(next, trim[other]),
      })
    },
    placement: {
      position: (node) => {
        const trim = normalizeRoofSegmentTrim(node)
        const atX = sideLine(node, trim, x)
        const atZ = sideLine(node, trim, z)
        return leg === 'X'
          ? [atX + SIDES[x].inward * trim[key], handleY(node), atZ]
          : [atX, handleY(node), atZ + SIDES[z].inward * trim[key]]
      },
      rotationY: () => (inward === 1 ? 0 : Math.PI),
    },
  }
}

/** The planes a segment's footprint is trimmed by: its four sides, and a cut across each corner. */
export const roofSegmentTrimHandles: HandleDescriptor<RoofSegmentNode>[] = [
  ...(Object.keys(SIDES) as Side[]).map(sideHandle),
  ...(Object.keys(CORNERS) as Corner[]).flatMap((corner) => [
    cornerHandle(corner),
    legHandle(corner, 'X'),
    legHandle(corner, 'Z'),
  ]),
]
