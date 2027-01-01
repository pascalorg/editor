import type { CoastalFacts } from './terrain-coastal-facts'

/**
 * What stands on the ground, against the ground: one measure for the model (read_terrain_facts) and
 * for a harness that states it. Every height is metres above the scene datum and every point is in
 * the site frame; the ground is the persisted terrain, or the flat datum where nobody shaped any.
 *
 * The facts are measured; `open` lists the ones past a stated limit, each with its number. The
 * limits are design context, said in the answer, not a code check.
 */

export type Pt = [number, number]
export type Range = { min: number; max: number }

export const TERRAIN_FACT_LIMITS = {
  /** Ground this far over a floor's top, a sill or a paved surface counts as over it. */
  groundOverM: 0.02,
  /** A floor edge this far over the ground stands in the air (the unguarded-drop threshold). */
  floorInAirM: 0.5,
  /** A floor that follows the ground this far over its level's base has taken that much of the storey. */
  floorLiftM: 0.15,
  /** A door's sill this far over what is outside it is more than one riser. */
  doorStepM: 0.2,
  /** How far from a wall the ground's fall is measured, and from how close to its face. */
  fallReachM: 3,
  fallFromM: 0.3,
  /** Ground rising more than this going away from a wall runs to it, unless it first falls this much from the wall's foot. */
  fallTowardPercent: 1,
  fallAtWallPercent: 2,
  /** The stretch from the wall's foot that fall is read over. */
  fallAtWallM: 0.5,
  /** A stretch of wall this long with the ground running to it is stated. */
  fallTowardLengthM: 1,
  /**
   * Water runs to a wall where the ground climbs from its foot, without first falling, over at
   * least this reach and by at least this much; a face the ground steps up at is not a climb.
   */
  runsToWallReachM: 1,
  runsToWallRiseM: 0.03,
  /** Ground this far over a floor, against a wall, is earth the wall holds. */
  earthAgainstM: 0.3,
  /** A paved surface this far off the ground is off it. */
  surfaceOffGroundM: 0.15,
  drivePercent: 18,
  walkPercent: 12.5,
  /** The end of a flight or a ramp this far from the ground or the sill misses it. */
  meetM: 0.05,
  /** A house this close to the top of a face this high stands at the edge of a drop. */
  dropEdgeM: 2,
  dropHeightM: 1,
  /** Ground steeper than this with no wall or face holding it is a bank to hold. */
  bankDeg: 45,
  bankAreaM2: 1,
} as const

export type TerrainFinding = {
  code:
    | 'ground_over_floor'
    | 'floor_in_air'
    | 'floor_lifted_by_ground'
    | 'floor_without_thickness'
    | 'floor_split'
    | 'room_without_floor'
    | 'door_above_ground'
    | 'door_below_ground'
    | 'ground_falls_to_wall'
    | 'window_below_ground'
    | 'room_light_behind_earth'
    | 'surface_off_ground'
    | 'surface_under_ground'
    | 'surface_steep'
    | 'steps_off_ground'
    | 'steps_miss_door'
    | 'ramp_end_off_ground'
    | 'ramp_steep'
    | 'ramp_side_unheld'
    | 'house_at_drop_edge'
    | 'steep_bank'
    | 'seabed_missing'
    | 'shore_abrupt'
    | 'structure_off_seabed'
    | 'structure_over_water'
    | 'boat_under_water'
    | 'water_as_solid'
  /** The node the fact is about. */
  id: string
  /** The number past its limit: metres, percent or degrees, as the message says. */
  value: number
  message: string
}

export type WallGroundFacts = {
  wallId: string
  /** The side of the lot the wall's outside faces, the street being the front; absent with no street edge. */
  side?: 'front' | 'rear' | 'left' | 'right'
  /** Unit vector from the wall to its outside. */
  outward: Pt
  lengthM: number
  /** The ground along the wall's outside foot. */
  groundM: Range
  /** The floor the wall stands on, over that ground: negative where the ground stands over the floor. */
  floorOverGroundM: Range
  /** How the ground falls going away from the wall, percent over `fallReachM`: negative rises. */
  fallAwayPercent: Range
  /** The same over the first half metre from the wall's foot: a fall here carries water off the wall even under a bank. */
  fallAtWallPercent: Range
  /** Length of the wall where the ground climbs from its foot without first falling: water runs to the wall. */
  fallsTowardLengthM: number
  /** How far under the wall's foot the lowest ground within 2.5 m of it lies: 0 where the ground only rises. */
  lowLineUnderFootM: Range
  /** Earth against the wall: the ground at its outside face over the floor inside (0 where it is lower). */
  earthAgainstM: { max: number; mean: number }
  /** Length of the wall with more than `earthAgainstM` of earth against it, and that earth's share of the storey height. */
  earthLengthM: number
  buriedShare: number
  /** A face the ground steps up at before the wall (a retaining face across an areaway): how far, how high. */
  faceBefore?: { distanceM: number; heightM: number }
  /** Windows in the wall: the sill of each against the ground outside it. */
  windows: { windowId: string; sillM: number; outsideM: number; underGroundM: number }[]
}

export type DoorGroundFacts = {
  doorId: string
  wallId: string
  levelId: string
  at: Pt
  sillM: number
  /** What is outside the door: the ground, or a slab laid there (a porch, a patio). */
  outside: 'ground' | 'slab'
  outsideId?: string
  outsideM: number
  /** Sill minus outside: positive is a step down to it, negative is ground or paving over the sill. */
  stepM: number
  /** Steps or a ramp whose upper end stands at this door. */
  servedBy?: string
}

export type HouseGroundFacts = {
  buildingId: string
  levelId: string
  /** `at-grade`, `partly-below-grade` or `below-grade`, as the level's standing is read everywhere. */
  standing: string
  /** The level's base: the plane its storey stands on, and its storey height from there. */
  levelBaseM: number
  storeyHeightM: number
  /** The top of the ground level's floor (its lowest and highest floor slab). */
  floorM: Range
  /**
   * What the storey keeps between its highest floor and its top. A floor that rests on the ground
   * follows the ground at its walls; the storey's top stays on the level's base.
   */
  clearHeightM: number
  /** The floor rests on the ground and follows it (an automatic floor plate), or stands where it was drawn. */
  floorFollowsGround: boolean
  /** How far the highest floor that follows the ground stands over the level's base; 0 with none. */
  followingFloorOverBaseM: number
  /** The ground under the floor. */
  groundM: { lowest: number; highest: number; mean: number }
  /** Floor top minus ground under it: negative where the ground stands over the floor. */
  floorOverGroundM: Range
  /** Share of the floor with the ground over it, and with more than `floorInAirM` of air under it. */
  groundOverFloorShare: number
  floorInAirShare: number
  walls: WallGroundFacts[]
  doors: DoorGroundFacts[]
  /** Rooms of the ground level along a wall that holds earth: what light their openings keep. */
  roomsAgainstEarth: {
    zoneId: string
    name: string
    /** Its length along outside walls, and along those that hold earth. */
    frontageM: number
    earthFrontageM: number
    /** Its windows and doors to the outside: with the ground under the sill, and with the ground over it. */
    openingsClear: number
    openingsUnderGround: number
    /** The room states artificial light and ventilation (its daylight declaration). */
    declared: boolean
  }[]
}

export type SurfaceGroundFacts = {
  slabId: string
  kind: string
  mode: 'flat' | 'draped'
  areaM2: number
  /** Surface top minus the ground under it. */
  overGroundM: Range
  /**
   * The slope of the surface itself (0 for a flat one). A drive or a walk is read the way it is
   * travelled: down its middle (the points farthest from its sides), along the side nearest each
   * point, over 3 m; any other surface by the ground's steepest slope under it.
   */
  slopePercent: { max: number; mean: number }
  /** A drive or a walk: its fall across the way it is travelled. */
  crossFallPercent?: { max: number; mean: number }
  /** The steepest the ground stands under any point of it (its edges on a batter included). */
  steepestGroundPercent: number
}

export type StepsGroundFacts = {
  stairId: string
  foot: Pt
  footM: number
  groundAtFootM: number
  /** Foot minus ground: positive stands in the air, negative is under the ground. */
  footOverGroundM: number
  topM: number
  /** The door whose sill the upper end stands at, and upper end minus that sill. */
  doorId?: string
  topOverSillM?: number
}

export type RampGroundFacts = {
  rampId: string
  lengthM: number
  maximumSlopePercent: number
  statedLimitPercent: number
  /** Each end: its height, the ground just beyond it, and the difference. */
  ends: { at: Pt; heightM: number; groundBeyondM: number; overGroundM: number }[]
  /**
   * The ground beside the ramp against its surface: the highest it stands over it (a cut) and
   * under it (a fill), the height of the ramp's own retaining sides, and the length of side
   * where a face higher than those sides, and than 0.3 m, stands with nothing to hold it.
   */
  sides: { cutMaxM: number; fillMaxM: number; retainingHeightM: number; unheldLengthM: number }
}

export type TerrainFacts = {
  hasTerrain: boolean
  houses: HouseGroundFacts[]
  surfaces: SurfaceGroundFacts[]
  steps: StepsGroundFacts[]
  ramps: RampGroundFacts[]
  /**
   * Faces that hold ground: terrain breaks, with the height they hold, and each house within 10 m
   * of one: on its high side (`top`) or its low side (`foot`), and how far its walls stand from it.
   */
  retaining: {
    breakId: string
    kind: string
    lengthM: number
    heightM: Range
    houses: { buildingId: string; standsAt: 'top' | 'foot'; distanceM: number }[]
  }[]
  /** Ground steeper than `bankDeg` inside the lot that no face holds. */
  banks: { steepestDeg: number; areaM2: number }
  /**
   * Earth moved against the ground before any tile was written (the frozen base field, or the
   * datum): a lot whose natural relief was itself written as tiles counts that relief here.
   */
  earthwork?: { cutM3: number; fillM3: number; against: 'base_field' | 'datum' }
  /** The seabed, the shore and what stands in the water; absent where no water is declared. */
  coastal?: CoastalFacts
  open: TerrainFinding[]
  limits: typeof TERRAIN_FACT_LIMITS
  section?: TerrainSection
  note?: string
}

export type TerrainSection = {
  from: Pt
  to: Pt
  lengthM: number
  /** The ground along the line at its breakpoints, `sM` metres from `from`. */
  ground: { sM: number; groundM: number }[]
  /** The floors the line passes over: where, and their top. */
  floors: { slabId: string; fromM: number; toM: number; topM: number; overGroundM: Range }[]
}
