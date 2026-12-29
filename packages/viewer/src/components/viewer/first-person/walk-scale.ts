/**
 * How tall the walker is, and all that follows from it. Every number of the walk that depends on the
 * body is here, in metres of a full-size person; `walkSize` gives them for any other height. It
 * imports nothing: the store takes its presets from here too.
 *
 * Crouch (hold Ctrl) swaps to a short capsule. It shrinks around the centre, so a crouch mid-jump also
 * lowers the head AND raises the feet, letting the player thread window openings. The float gap counts
 * toward the obstacle height (the capsule rides `float` above the ground), so crouching lowers it too:
 * crouched span is 0.25 + 0.7 = 0.95 m, which fits a 1 m opening.
 */
export type WalkCapsule = [
  radius: number,
  length: number,
  capSegments: number,
  radialSegments: number,
]
export const STAND_CAPSULE: WalkCapsule = [0.25, 0.8, 4, 8]
export const CROUCH_CAPSULE: WalkCapsule = [0.25, 0.2, 4, 8]
export const STAND_FLOAT_HEIGHT = 0.5
export const CROUCH_FLOAT_HEIGHT = 0.25
export const FLOAT_SPRING = 1200
export const WALK_GRAVITY = 9.81
/** From the middle of the resting capsule up to the eyes. */
export const CAMERA_EYE_OFFSET = 0.45
export const CROUCH_EYE_OFFSET = 0.1
/** From the eyes of a spawn down to the middle of the capsule that is put there. */
export const CONTROLLER_CENTER_FROM_EYE = 0.85
/** The eyes of a spawn over its floor. */
const SPAWN_EYE = 1.65
export const CROUCH_WALK_SPEED = 1
export const CROUCH_RUN_SPEED = 1.4
export const JUMP_SPEED = 5
export const EYE_LERP_SPEED = 12
/** Air left over the head of who stands up. */
const HEAD_AIR = 0.05

/**
 * From the middle of the resting capsule down to the floor it floats over. Its spring gives way under
 * its weight, by 8 mm: without that, the soles are as far under every floor.
 */
const restHeight = ([radius, length]: readonly number[], float: number) =>
  length! / 2 + radius! + float - WALK_GRAVITY / FLOAT_SPRING
export const STAND_REST = restHeight(STAND_CAPSULE, STAND_FLOAT_HEIGHT)
export const CROUCH_REST = restHeight(CROUCH_CAPSULE, CROUCH_FLOAT_HEIGHT)
/**
 * Headroom (from the crouched centre, upward) required before standing up: standing raises the centre
 * by half the length delta plus the float delta, and its top sits length / 2 + radius above that.
 */
export const STAND_CLEARANCE = 1.25

export const MIN_WALK_SCALE = 0.55
export const MAX_WALK_SCALE = 1.35
/** In the order the control goes through them. */
export const WALK_SCALE_PRESETS = [
  { name: 'Human', scale: 1 },
  { name: 'Compact', scale: 0.66 },
  { name: 'Tall', scale: 1.22 },
] as const

/** Anything that is not a height is a person's. */
export const clampWalkScale = (scale: number) =>
  Number.isFinite(scale) ? Math.min(MAX_WALK_SCALE, Math.max(MIN_WALK_SCALE, scale)) : 1

/** The preset after this one; from a height in between, back to the first. */
export function nextWalkScale(scale: number): number {
  const at = WALK_SCALE_PRESETS.findIndex((preset) => preset.scale === scale)
  return WALK_SCALE_PRESETS[(at + 1) % WALK_SCALE_PRESETS.length]!.scale
}

export type WalkStance = {
  capsule: WalkCapsule
  float: number
  /** From the middle of the resting capsule down to the soles, and up to the eyes. */
  rest: number
  eye: number
  /** From the floor to the top of the head. */
  height: number
}
export type WalkSize = {
  scale: number
  stand: WalkStance
  crouch: WalkStance
  /** Share of a full-size person's speeds. */
  pace: number
  jump: number
  /** From the eyes of a spawn down to the middle of the capsule. */
  belowSpawn: number
}

const heightOf = ([radius, length]: WalkCapsule, float: number) => float + 2 * radius + length

const HUMAN: WalkSize = {
  scale: 1,
  stand: {
    capsule: STAND_CAPSULE,
    float: STAND_FLOAT_HEIGHT,
    rest: STAND_REST,
    eye: CAMERA_EYE_OFFSET,
    height: heightOf(STAND_CAPSULE, STAND_FLOAT_HEIGHT),
  },
  crouch: {
    capsule: CROUCH_CAPSULE,
    float: CROUCH_FLOAT_HEIGHT,
    rest: CROUCH_REST,
    eye: CROUCH_EYE_OFFSET,
    height: heightOf(CROUCH_CAPSULE, CROUCH_FLOAT_HEIGHT),
  },
  pace: 1,
  jump: JUMP_SPEED,
  belowSpawn: CONTROLLER_CENTER_FROM_EYE,
}

/** The girth changes less than the height, and the straight part of the capsule takes up the rest. */
function scaled({ capsule, float, eye, height }: WalkStance, scale: number): WalkStance {
  const radius = Math.min(0.28, Math.max(0.16, capsule[0] * scale))
  const own = float * scale
  const span: WalkCapsule = [radius, height * scale - own - 2 * radius, capsule[2], capsule[3]]
  return {
    capsule: span,
    float: own,
    rest: restHeight(span, own),
    eye: eye * scale,
    height: height * scale,
  }
}

/** The walker at a scale. Full size is the constants above themselves, not a product of them. */
export function walkSize(wanted: number): WalkSize {
  const scale = clampWalkScale(wanted)
  if (scale === 1) return HUMAN
  // Legs swing like pendulums: speeds go with the root of their length, and so a jump with the height.
  const pace = Math.sqrt(scale)
  return {
    scale,
    stand: scaled(HUMAN.stand, scale),
    crouch: scaled(HUMAN.crouch, scale),
    pace,
    jump: JUMP_SPEED * pace,
    belowSpawn: SPAWN_EYE - (SPAWN_EYE - CONTROLLER_CENTER_FROM_EYE) * scale,
  }
}

/** Room needed over the middle of a capsule to become another one with its soles where they are. */
export function clearanceFor(from: WalkStance, to: WalkStance): number {
  if (from === HUMAN.crouch && to === HUMAN.stand) return STAND_CLEARANCE
  return to.rest - from.rest + to.capsule[1] / 2 + to.capsule[0] + HEAD_AIR
}

/** Metres from the floor to the eyes of who stands. */
export const walkEyeHeight = (scale: number) => {
  const { rest, eye } = walkSize(scale).stand
  return rest + eye
}
