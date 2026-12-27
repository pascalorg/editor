/**
 * How every drawing, placing and moving tool feels: what it catches on and from how far, how it
 * turns, what counts as a drag, and its keys. Both views and all kinds read these, so a change
 * here changes them together.
 *
 * Distances are metres in the plan unless the group says pixels. Geometry tolerances (whether two
 * walls join, whether two numbers are the same) are not here: they decide what is true, not how it
 * feels.
 */
export const TUNING = {
  /** Lining up with other things, and with the grid. */
  line: {
    /** Edges and centres of anything drawn, placed or moved. Higher: guides grab early and are hard to leave; lower: you must aim. */
    align: 0.08,
    /** Two parallel walls coming level while one moves. Higher: walls jump level from further off; lower: they glide past. */
    parallelWall: 0.15,
    /** A gutter's end meeting another gutter. Higher: ends join sooner; lower: a gap is easier to leave. */
    gutterEnd: 0.1,
    /** A painted region being drawn on a wall. Higher: corners stick to openings and trims; lower: free-hand. */
    wallRegion: 0.1,
    /** The edge of a painted wall region being dragged. Higher: sticks to openings and trims; lower: free-hand. */
    wallRegionEdge: 0.08,
    /** A painted region being drawn on a floor. Higher: corners stick to the room's; lower: free-hand. */
    floorRegion: 0.1,
    /** A wall cut lining up with something across the room. Higher: the cut jumps to it; lower: it stays under the pointer. */
    wallCut: 0.2,
    /** A room divider lining up with its earlier points. Higher: squares itself more; lower: keeps small jogs. */
    divider: 0.15,
    /** A cabinet's depth matching its neighbour's. Higher: depths even out by themselves; lower: small steps are kept. */
    cabinetDepth: 0.02,
    /** A cabinet's side meeting a wall's end or another cabinet. Higher: runs close up sooner; lower: fillers are easier to leave. */
    cabinetSide: 0.08,
    /** Something placed on a structural grid line. Higher: columns jump to the grid; lower: they can sit just off it. */
    structuralGrid: 0.25,
    /** A lean-to's side edge meeting its wall's end. Higher: fills the wall sooner; lower: stops short more easily. */
    leanToEdge: 0.25,
    /** A lean-to's top meeting a height on its wall. Higher: jumps to eaves and sills; lower: any height holds. */
    leanToHeight: 0.15,
    /** A lean-to's top meeting a roof edge. Higher: tucks under the roof sooner; lower: must be aimed. */
    leanToRoofEdge: 0.3,
    /** An element's side bound to an axis. Higher: binds from further off; lower: must be dropped on it. */
    intentAxis: 0.25,
    /** An element's top bound to a level above. Higher: reaches up by itself; lower: keeps its own height. */
    intentTop: 0.12,
  },

  /** Drawing walls, and whatever joins them. */
  wall: {
    /** Joining a wall's side with snapping on. Higher: ends jump to walls; lower: stopping just short is easy. */
    join: 0.35,
    /** Joining a wall with snapping off or on the grid only. Higher: hard to stay off a wall; lower: rooms are left open by a hair. */
    touch: 0.05,
    /** A wall's corner. Higher: corners win over everything near; lower: a point beside a corner is possible. */
    corner: 0.7,
    /** A wall's middle. Higher: middles pull along the whole wall; lower: they are hard to find. */
    middle: 0.5,
    /** Where two walls cross. Higher: crossings pull; lower: they are hard to find. */
    crossing: 0.5,
    /** The wall under the pointer when a door or window is moved in the plan. Higher: a wall further off takes it; lower: it lets go sooner. */
    openingHost: 0.4,
    /** The wall a door or window is drawn into in the plan. Higher: a wall further off takes it; lower: the pointer must be on it. */
    openingPick: 0.5,
    /** A pulled wall or a run after its first point. Higher: that target wins from further off; lower: the length stays as pointed. */
    pull: {
      endpoint: 0.3,
      special: 0.2,
      intersection: 0.2,
      wall: 0.25,
      alignment: 0.15,
      /** How near a guide must pass to be drawn at all. Higher: more lines on screen; lower: fewer to catch. */
      guide: 0.6,
    },
    /** How near a crossing of guides must be to be marked. Higher: more marks; lower: a cleaner screen. */
    pullCrossingShown: 0.75,
    /** Slabs, ceilings and other outlines drawn against walls. Higher: corners land on walls sooner; lower: they stay under the pointer. */
    outline: { endpoint: 0.38, midpoint: 0.28, intersection: 0.28, wall: 0.18 },
    /** A roof's edge over a wall. Higher: roofs sit on walls by themselves; lower: overhangs are kept. */
    roof: 0.25,
  },

  /** Fences, and lines drawn by hand. */
  fence: {
    /** Another fence's end. Higher: fences close up; lower: a gap is easier to leave. */
    corner: 0.28,
    /** Another fence's side. Higher: tees form sooner; lower: a fence can stop beside another. */
    side: 0.16,
    /** Distance between points of a line drawn by hand. Higher: rounder and lighter; lower: follows every shake. */
    freehandSample: 0.2,
    /** How far a hand-drawn line may be straightened. Higher: smoother; lower: closer to the stroke. */
    freehandSmooth: 0.08,
    /** The least the pointer moves before a hand-drawn line gains a point. Higher: coarser; lower: more points. */
    freehandMove: 0.03,
  },

  /** What a placed thing lands on. */
  host: {
    /** A post, beam or gutter that is not quite under the pointer. Higher: thin things are easy to hit; lower: the pointer must be on them. */
    member: 0.35,
    /** A deck's or floor's edge, for a lean-to. Higher: takes an edge further off; lower: stands free sooner. */
    leanToFloorEdge: 0.35,
    /** A lean-to run going on from the one before. Higher: runs join from further off; lower: two can stand close. */
    leanToRun: 0.5,
    /** The end of a cabinet run, for a new cabinet. Higher: runs grow by themselves; lower: a cabinet can stand close by. */
    cabinetRun: 0.25,
    /** The middle line of a wall or post, for what goes on it. Higher: centres itself; lower: stays under the pointer. */
    axis: 0.15,
    /** A connection of the same system, for what goes on it. Higher: plugs in by itself; lower: can stand beside it. */
    connection: 0.25,
    /** The edge of a floor above, for a stair's top. Higher: stairs reach for floors; lower: they keep their own height. */
    stairTop: 0.75,
    /** The same edge once the stair is on it. Higher: harder to pull off; lower: lets go sooner. */
    stairTopHeld: 1.25,
    /** An outlet that is already in the gutter, for a new downspout. Higher: outlets are shared; lower: a second one is drilled nearby. */
    gutterOutlet: 0.3,
  },

  /** Ducts and pipes. */
  run: {
    /** Another connection, for anything moved whole. Higher: plugs in from further off; lower: must be aimed. */
    connectionMove: 0.5,
    /** Another connection, for one end or point of a run. Higher: plugs in from further off; lower: must be aimed. */
    connectionEnd: 0.4,
    /** The side of a duct, for a branch. Higher: tees form sooner; lower: a run can pass close by. */
    ductSide: 0.35,
    /** The side of a pipe, for a branch. Higher: tees form sooner; lower: a run can pass close by. */
    pipeSide: 0.3,
    /** How far past its edges a wall holds the run that started on it. Higher: runs round the corner later; lower: they leave it at once. */
    wallEdge: 0.1,
    /** Pixels to a connection seen on screen. Higher: easy to hit from afar; lower: neighbours are easier to tell apart. */
    connectionPx: 16,
    /** Pixels a joined end may be from the pointer. Higher: accepts a join that looks off; lower: refuses more. */
    joinedPx: 12,
    /** Pixels to a guide that goes up or down. Higher: runs climb by accident; lower: climbing must be aimed. */
    climbPx: 8,
    /** The same guide once followed. Higher: hard to leave; lower: flickers between climbing and level. */
    climbHeldPx: 16,
    /** Pixels of pointer per metre going straight up. Higher: slower and finer; lower: faster. */
    risePxPerMetre: 100,
  },

  /** Closing an outline on its first point. */
  close: {
    /** A zone in the plan. Higher: closes early; lower: a corner near the start is possible. */
    zone: 0.25,
    /** A divider's island. Higher: closes early; lower: a corner near the start is possible. */
    island: 0.3,
    /** A divider's point on the room's edge. Higher: ends on the edge sooner; lower: can turn close to it. */
    roomEdge: 0.5,
    /** Pixels, for a painted floor region. Higher: closes early; lower: must be aimed. */
    regionPx: 10,
  },

  /** The measuring and dimension tools. */
  measure: {
    /** Pixels to a guide along an axis. Higher: measures straight more often; lower: slants are easier. */
    axisPx: 16,
    /** Pixels before that guide lets go. Higher: hard to leave; lower: flickers. */
    axisHeldPx: 24,
    /** Pixels within which nearby guides show. Higher: more lines on screen; lower: a cleaner screen. */
    guidePx: 40,
    /** Pixels to a corner in the plan. Higher: corners win; lower: a point beside one is possible. */
    cornerPx: 16,
    /** Pixels to an edge in the plan. Higher: edges win; lower: open space is easier. */
    edgePx: 10,
    /** Pixels to a point of a measurement, to take it again. Higher: easy to grab; lower: easier to start beside it. */
    pointPx: 12,
    /** Pixels to the middle of a measurement's side. Higher: easy to grab; lower: its ends are easier. */
    middlePx: 10,
    /** A named part (a face, a centre) the measurement then follows. Higher: follows more; lower: stays where it was put. */
    feature: 0.2,
    /** The same with Alt held. Higher: follows what it only passes; lower: never follows. */
    featureFree: 0.012,
  },

  /** Grid and height steps. */
  grid: {
    /** The steps the grid button goes through. Higher: tidier plans; lower: finer placement. */
    steps: [0.5, 0.25, 0.1, 0.05] as (0.5 | 0.25 | 0.1 | 0.05)[],
    /** The plan's own grid when no step is given. Higher: coarser; lower: finer. */
    plan: 0.5,
    /** The step when a caller gives none. Higher: coarser; lower: finer. */
    fallback: 0.25,
    /** The floor height of a room, by its buttons and its arrow. Higher: fewer presses; lower: finer heights. */
    roomHeight: 0.05,
  },

  /** Turning, in radians. */
  turn: {
    /** The directions a drawn line and a turned handle hold to. Higher: fewer, cleaner angles; lower: more of them. */
    step: Math.PI / 12,
    /** One press of a turn key. Higher: fewer presses to face about; lower: finer. */
    key: Math.PI / 4,
    /** How far off straight or square a run still counts as it. Higher: rooms stay square; lower: slight angles are easy. */
    squareHold: (7 * Math.PI) / 180,
    /** A turn by dragging, per pixel. Higher: quicker; lower: finer. */
    perPixel: Math.PI / 180,
  },

  /** What counts as a corner of an outline that is dragged by its points: a floor, an opening, a lawn. */
  outline: {
    /** Degrees it turns at a corner; our arcs turn 15 or less at a point. Higher: blunt corners join a curve; lower: coarse curves break into corners. */
    cornerDeg: 20,
    /** Metres within which points are one place: outlines cut by the machine take steps under a millimetre. Higher: small notches lose a dot; lower: such steps get dots. */
    sameCornerM: 0.002,
    /** Points in a row that hardly turn before they are one curve. Higher: short arcs keep a dot on each point; lower: points put in by hand lose theirs. */
    curvePoints: 3,
    /** Times its straight distance a curve may be long as one side; a half circle is 1.6. Higher: rounder sides without a dot, which swell when an end is pulled; lower: more dots on arcs. */
    curveReach: 2,
    /** Dots on an outline that has no corners of its own. Higher: more to shape a circle by; lower: less in the way. */
    leastCorners: 4,
    /** Dots at most on a winding outline without corners. Higher: finer shaping; lower: less in the way. */
    mostCorners: 8,
  },

  /** A click or a drag, in pixels and milliseconds. */
  press: {
    /** Travel that makes a press a drag. Higher: shaky clicks stay clicks; lower: drags start at once. */
    dragPx: 4,
    /** Travel that spoils a click of a drawing tool on the floor. Higher: a small slip still places; lower: it does not. */
    placePx: 5,
    /** Travel that makes a right press an orbit and no cancel. Higher: cancels more; lower: orbits more. */
    cancelPx: 5,
    /** How long a right press may last and still cancel. Higher: slow clicks cancel; lower: only quick ones. */
    cancelMs: 250,
  },

  /** The tools' own keys, as `KeyboardEvent.key` gives them unshifted. The hints on screen read them too. */
  keys: {
    /** Turns what is placed or moved, or flips it. */
    turn: 'r',
    /** Turns it back. */
    turnBack: 't',
    /** Sends a run straight up or down. */
    vertical: 'v',
    /** The next kind of door or window. */
    type: 'o',
    /** The next look of a door or window. */
    look: 'l',
    /** The next form of a lean-to. */
    form: 'f',
    /** A cabinet as an island. */
    island: 'i',
    /** The next shape of a duct, or waste and vent for a pipe. */
    system: 'q',
    /** A pipe with a fall, or level. */
    slope: 's',
    /** Hangers on a run. */
    hangers: 'h',
    /** A smaller duct or pipe. */
    smaller: '[',
    /** A larger one. */
    larger: ']',
  },
}

export type TuningKey = keyof typeof TUNING.keys

/** Whether a pressed key is a tool's own, whatever its case. */
export const isToolKey = (key: string, name: TuningKey): boolean =>
  key.toLowerCase() === TUNING.keys[name]

/** 1 for the turn key, -1 for the one that turns back, 0 for any other. */
export const keyTurn = (key: string): 1 | -1 | 0 =>
  isToolKey(key, 'turn') ? 1 : isToolKey(key, 'turnBack') ? -1 : 0

/** A tool key as a hint shows it. */
export const keyLabel = (...names: TuningKey[]): string =>
  names.map((name) => TUNING.keys[name].toUpperCase()).join(' / ')

/** Kept for published plugins (bath space): how far a wall in the plan reaches for what hangs on it. */
export const WALL_SNAP_DISTANCE_M = TUNING.wall.openingHost
