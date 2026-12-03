// Writes tiny IFC4 files for importer regression tests: one storey (at z = 0
// unless an elevation is given), metres, elements placed in IFC plan
// coordinates (x east, y north).

type Vec2 = [number, number]
type Vec3 = [number, number, number]

const num = (value: number) => {
  const text = String(Math.round(value * 1e9) / 1e9)
  return text.includes('.') || text.includes('e') ? text : `${text}.`
}

export class IfcBuilder {
  private readonly lines: string[] = []
  private nextId = 100
  private nextGuid = 100
  private readonly contained: number[] = []
  private readonly spaces: number[] = []
  /** Elevation of the single storey, metres (IFC datum, may be negative). */
  private readonly elevation: number

  /** Placement of the storey: at its own elevation, as authoring tools write it. */
  private readonly storeyAxis: number
  private readonly units: number[]
  /** The single storey's express id. */
  readonly storey = 33

  /** `units` are the project's unit entities (default: metres). */
  constructor(options: { elevation?: number; units?: string[] } = {}) {
    this.elevation = options.elevation ?? 0
    this.storeyAxis = this.add(`IFCAXIS2PLACEMENT3D(#${this.point([0, 0, this.elevation])},$,$)`)
    this.units = (options.units ?? ['IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.)']).map((unit) =>
      this.add(unit),
    )
  }

  /** Any entity, written as given; returns its express id. */
  entity(text: string) {
    return this.add(text)
  }

  /** An IfcPropertySet of single values; each value is STEP text such as `IFCLABEL('x')`. */
  propertySet(name: string, properties: Array<[string, string, number?]>) {
    const ids = properties.map(([propName, value, unit]) =>
      this.add(`IFCPROPERTYSINGLEVALUE('${propName}',$,${value},${unit ? `#${unit}` : '$'})`),
    )
    return this.add(
      `IFCPROPERTYSET(${this.guid()},$,'${name}',$,(${ids.map((id) => `#${id}`).join(',')}))`,
    )
  }

  /** An IfcElementQuantity; each entry is [entity, name, value, unit?]. */
  quantitySet(name: string, quantities: Array<[string, string, number, number?]>) {
    const ids = quantities.map(([entity, qName, value, unit]) =>
      this.add(`${entity}('${qName}',$,${unit ? `#${unit}` : '$'},${num(value)},$)`),
    )
    return this.add(
      `IFCELEMENTQUANTITY(${this.guid()},$,'${name}',$,$,(${ids.map((id) => `#${id}`).join(',')}))`,
    )
  }

  /** Relates `definition` (a set definition or set-valued STEP text) to `owners`. */
  defines(owners: number[], definition: number | string) {
    const relating = typeof definition === 'number' ? `#${definition}` : definition
    this.add(
      `IFCRELDEFINESBYPROPERTIES(${this.guid()},$,$,$,(${owners.map((id) => `#${id}`).join(',')}),${relating})`,
    )
  }

  private add(entity: string): number {
    const id = this.nextId++
    this.lines.push(`#${id}=${entity};`)
    return id
  }

  private guid() {
    return `'${String(this.nextGuid++).padStart(22, '0')}'`
  }

  private point(values: number[]) {
    return this.add(`IFCCARTESIANPOINT((${values.map(num).join(',')}))`)
  }

  private direction(values: number[]) {
    return this.add(`IFCDIRECTION((${values.map(num).join(',')}))`)
  }

  /** A placement relative to the storey: origin, local x and local z. */
  private placement(origin: Vec3, xAxis: Vec3 = [1, 0, 0], zAxis: Vec3 = [0, 0, 1]) {
    const axis2 = this.add(
      `IFCAXIS2PLACEMENT3D(#${this.point(origin)},#${this.direction(zAxis)},#${this.direction(xAxis)})`,
    )
    return this.add(`IFCLOCALPLACEMENT(#32,#${axis2})`)
  }

  private polyline(points: Vec2[], closed: boolean) {
    const ids = points.map((point) => this.point(point))
    if (closed) ids.push(ids[0]!)
    return this.add(`IFCPOLYLINE((${ids.map((id) => `#${id}`).join(',')}))`)
  }

  private profile(outline: Vec2[], holes: Vec2[][] = []) {
    const outer = this.polyline(outline, true)
    if (!holes.length) return this.add(`IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,$,#${outer})`)
    const inner = holes.map((hole) => `#${this.polyline(hole, true)}`).join(',')
    return this.add(`IFCARBITRARYPROFILEDEFWITHVOIDS(.AREA.,$,#${outer},(${inner}))`)
  }

  private body(outline: Vec2[], depth: number, options: { holes?: Vec2[][]; down?: boolean } = {}) {
    const profile = this.profile(outline, options.holes)
    const direction = this.direction([0, 0, options.down ? -1 : 1])
    const solid = this.add(`IFCEXTRUDEDAREASOLID(#${profile},#6,#${direction},${num(depth)})`)
    return this.add(`IFCSHAPEREPRESENTATION(#8,'Body','SweptSolid',(#${solid}))`)
  }

  private shape(...representations: number[]) {
    return this.add(
      `IFCPRODUCTDEFINITIONSHAPE($,$,(${representations.map((id) => `#${id}`).join(',')}))`,
    )
  }

  /**
   * A wall along start → end whose body spans [low, high] on its local Y
   * (left of the axis). A layer set usage records that span when asked.
   */
  wall(options: {
    start: Vec2
    end: Vec2
    low: number
    high: number
    height?: number
    layerUsage?: boolean
  }) {
    const dx = options.end[0] - options.start[0]
    const dy = options.end[1] - options.start[1]
    const length = Math.hypot(dx, dy)
    const placement = this.placement(
      [options.start[0], options.start[1], 0],
      [dx / length, dy / length, 0],
    )
    const axis = this.add(
      `IFCSHAPEREPRESENTATION(#8,'Axis','Curve2D',(#${this.polyline(
        [
          [0, 0],
          [length, 0],
        ],
        false,
      )}))`,
    )
    const body = this.body(
      [
        [0, options.low],
        [length, options.low],
        [length, options.high],
        [0, options.high],
      ],
      options.height ?? 2.7,
    )
    const wall = this.add(
      `IFCWALL(${this.guid()},$,'Wall',$,$,#${placement},#${this.shape(axis, body)},$,.STANDARD.)`,
    )
    this.contained.push(wall)
    if (options.layerUsage) {
      const material = this.add(`IFCMATERIAL('Block',$,$)`)
      const layer = this.add(
        `IFCMATERIALLAYER(#${material},${num(options.high - options.low)},$,$,$,$,$)`,
      )
      const set = this.add(`IFCMATERIALLAYERSET((#${layer}),'Wall',$)`)
      const usage = this.add(
        `IFCMATERIALLAYERSETUSAGE(#${set},.AXIS2.,.POSITIVE.,${num(options.low)},$)`,
      )
      this.add(`IFCRELASSOCIATESMATERIAL(${this.guid()},$,$,$,(#${wall}),#${usage})`)
    }
    return { wall, placement }
  }

  /**
   * A wall whose body is a positioned rectangle profile and which carries no
   * Axis curve — the authoring pattern where the profile's own Position places
   * it along the wall (a rectangle centred on its origin, then moved by
   * (length/2, 0)). `profileRotation` rotates that profile in its own frame.
   */
  rectangleProfileWall(options: {
    start: Vec2
    end: Vec2
    thickness: number
    height?: number
    profileOffset?: Vec2
    profileRotation?: number
    /** Profile XDim/YDim, when the rectangle is not the wall's own length × thickness. */
    profileDims?: [number, number]
  }) {
    const dx = options.end[0] - options.start[0]
    const dy = options.end[1] - options.start[1]
    const length = Math.hypot(dx, dy)
    const placement = this.placement(
      [options.start[0], options.start[1], 0],
      [dx / length, dy / length, 0],
    )
    const offset = options.profileOffset ?? [length / 2, 0]
    const rotation = options.profileRotation ?? 0
    const position = this.add(
      `IFCAXIS2PLACEMENT2D(#${this.point(offset)}${
        rotation ? `,#${this.direction([Math.cos(rotation), Math.sin(rotation)])}` : ''
      })`,
    )
    const [xDim, yDim] = options.profileDims ?? [length, options.thickness]
    const profile = this.add(
      `IFCRECTANGLEPROFILEDEF(.AREA.,$,#${position},${num(xDim)},${num(yDim)})`,
    )
    const solid = this.add(
      `IFCEXTRUDEDAREASOLID(#${profile},#6,#${this.direction([0, 0, 1])},${num(options.height ?? 2.7)})`,
    )
    const body = this.add(`IFCSHAPEREPRESENTATION(#8,'Body','SweptSolid',(#${solid}))`)
    const wall = this.add(
      `IFCWALL(${this.guid()},$,'Wall',$,$,#${placement},#${this.shape(body)},$,.STANDARD.)`,
    )
    this.contained.push(wall)
    return { wall, placement }
  }

  /**
   * Stepped body of a straight flight on [0, width] × [0, run]: one block per
   * riser, climbing along +y from y = 0 (or from y = run when `descending`),
   * turned by `rotation` radians about the origin.
   */
  private steps(
    width: number,
    run: number,
    rise: number,
    risers: number,
    descending = false,
    rotation = 0,
  ) {
    const going = run / risers
    const up = this.direction([0, 0, 1])
    const turn = ([x, y]: Vec2): Vec2 => [
      x * Math.cos(rotation) - y * Math.sin(rotation),
      x * Math.sin(rotation) + y * Math.cos(rotation),
    ]
    const solids = Array.from({ length: risers }, (_, index) => {
      const height = ((descending ? risers - index : index + 1) * rise) / risers
      const profile = this.profile(
        (
          [
            [0, index * going],
            [width, index * going],
            [width, (index + 1) * going],
            [0, (index + 1) * going],
          ] as Vec2[]
        ).map(turn),
      )
      return this.add(`IFCEXTRUDEDAREASOLID(#${profile},#6,#${up},${num(height)})`)
    })
    return this.add(
      `IFCSHAPEREPRESENTATION(#8,'Body','SweptSolid',(${solids.map((id) => `#${id}`).join(',')}))`,
    )
  }

  /**
   * A stair with one decomposed IfcStairFlight that has no representation, the
   * way many exporters write the steps on the IfcStair and leave the flight
   * empty. `withBody: false` leaves the IfcStair without one too; `flatBody`
   * gives it a plain block that does not say which end it climbs from;
   * `bodyRotation` turns the body inside the stair's frame (radians).
   * `flightRotation` (radians) moves the body onto the flight instead, under its
   * own placement turned that far, and leaves the stair body-less.
   */
  stair(
    options: {
      at?: Vec2
      width?: number
      run?: number
      rise?: number
      risers?: number
      treads?: number
      riserHeight?: number
      treadLength?: number
      withBody?: boolean
      flatBody?: boolean
      descending?: boolean
      bodyRotation?: number
      flightRotation?: number
      predefinedType?: string
    } = {},
  ) {
    const at = options.at ?? [0, 0]
    const width = options.width ?? 1.0
    const run = options.run ?? 4.2
    const rise = options.rise ?? 2.9
    const risers = options.risers ?? 16
    const treads = options.treads ?? 15
    const riserHeight = options.riserHeight ?? rise / risers
    const treadLength = options.treadLength ?? run / treads
    const placement = this.placement([at[0], at[1], 0])
    const onFlight = options.flightRotation !== undefined
    const flightTurn = options.flightRotation ?? 0
    const flightPlacement = onFlight
      ? this.placement([at[0], at[1], 0], [Math.cos(flightTurn), Math.sin(flightTurn), 0])
      : placement
    const flightBody = onFlight ? `#${this.shape(this.steps(width, run, rise, risers))}` : '$'
    const representation =
      options.withBody === false || onFlight
        ? '$'
        : `#${this.shape(
            options.flatBody
              ? this.body(
                  [
                    [0, 0],
                    [width, 0],
                    [width, run],
                    [0, run],
                  ],
                  rise,
                )
              : this.steps(width, run, rise, risers, options.descending, options.bodyRotation),
          )}`
    const stair = this.add(
      `IFCSTAIR(${this.guid()},$,'Stair',$,$,#${placement},${representation},$,.${options.predefinedType ?? 'STRAIGHT_RUN_STAIR'}.)`,
    )
    const flight = this.add(
      `IFCSTAIRFLIGHT(${this.guid()},$,'Flight',$,$,#${flightPlacement},${flightBody},$,${risers},${treads},${num(
        riserHeight,
      )},${num(treadLength)},.STRAIGHT.)`,
    )
    this.add(`IFCRELAGGREGATES(${this.guid()},$,$,$,#${stair},(#${flight}))`)
    this.contained.push(stair)
    return { stair, flight }
  }

  /**
   * A body-less stair decomposed into two stepped flights that turn back on
   * each other: up +y from the origin, then up -y beside the first, from half
   * the rise.
   */
  switchbackStair(options: { width?: number; run?: number; rise?: number; risers?: number } = {}) {
    const width = options.width ?? 1.0
    const run = options.run ?? 2.4
    const rise = options.rise ?? 2.9
    const risers = options.risers ?? 16
    const half = risers / 2
    const placement = this.placement([0, 0, 0])
    const stair = this.add(
      `IFCSTAIR(${this.guid()},$,'Stair',$,$,#${placement},$,$,.HALF_TURN_STAIR.)`,
    )
    const flight = (origin: Vec3, xAxis: Vec3) =>
      this.add(
        `IFCSTAIRFLIGHT(${this.guid()},$,'Flight',$,$,#${this.placement(origin, xAxis)},#${this.shape(
          this.steps(width, run, rise / 2, half),
        )},$,${half},${half - 1},${num(rise / risers)},${num(run / half)},.STRAIGHT.)`,
      )
    const flights = [flight([0, 0, 0], [1, 0, 0]), flight([2 * width, run, rise / 2], [-1, 0, 0])]
    this.add(
      `IFCRELAGGREGATES(${this.guid()},$,$,$,#${stair},(${flights.map((id) => `#${id}`).join(',')}))`,
    )
    this.contained.push(stair)
    return { stair, flights }
  }

  /** A door centred `station` metres along the wall from its start. */
  door(host: { wall: number; placement: number }, station: number, width = 0.9, height = 2.1) {
    const axis2 = this.add(
      `IFCAXIS2PLACEMENT3D(#${this.point([station, 0, 0])},#${this.direction([0, 0, 1])},#${this.direction([1, 0, 0])})`,
    )
    const placement = this.add(`IFCLOCALPLACEMENT(#${host.placement},#${axis2})`)
    const body = this.body(
      [
        [-width / 2, -0.5],
        [width / 2, -0.5],
        [width / 2, 0.5],
        [-width / 2, 0.5],
      ],
      height,
    )
    const opening = this.add(
      `IFCOPENINGELEMENT(${this.guid()},$,'Opening',$,$,#${placement},#${this.shape(body)},$,.OPENING.)`,
    )
    this.add(`IFCRELVOIDSELEMENT(${this.guid()},$,$,$,#${host.wall},#${opening})`)
    const door = this.add(
      `IFCDOOR(${this.guid()},$,'Door',$,$,#${placement},$,$,${num(height)},${num(width)},.DOOR.,.SINGLE_SWING_LEFT.,$)`,
    )
    this.add(`IFCRELFILLSELEMENT(${this.guid()},$,$,$,#${opening},#${door})`)
    this.contained.push(door)
    return door
  }

  space(name: string, outline: Vec2[], height = 2.7) {
    const placement = this.placement([0, 0, 0])
    const space = this.add(
      `IFCSPACE(${this.guid()},$,'${name}',$,$,#${placement},#${this.shape(this.body(outline, height))},'${name}',.ELEMENT.,.INTERNAL.,$)`,
    )
    this.spaces.push(space)
    return space
  }

  /** A floor slab extruded down from `top`. */
  slab(name: string, outline: Vec2[], top: number, thickness: number, holes: Vec2[][] = []) {
    const placement = this.placement([0, 0, top])
    const slab = this.add(
      `IFCSLAB(${this.guid()},$,'${name}',$,$,#${placement},#${this.shape(
        this.body(outline, thickness, { holes, down: true }),
      )},$,.FLOOR.)`,
    )
    this.contained.push(slab)
    return slab
  }

  /** A covering whose underside is at `bottom`, optionally tilted about IFC x. */
  covering(
    type: 'CEILING' | 'FLOORING',
    outline: Vec2[],
    bottom: number,
    thickness: number,
    options: { holes?: Vec2[][]; tiltDegrees?: number } = {},
  ) {
    const tilt = ((options.tiltDegrees ?? 0) * Math.PI) / 180
    const placement = this.placement(
      [0, 0, bottom],
      [1, 0, 0],
      [0, -Math.sin(tilt), Math.cos(tilt)],
    )
    const covering = this.add(
      `IFCCOVERING(${this.guid()},$,'${type === 'CEILING' ? 'Ceiling' : 'Flooring'}',$,$,#${placement},#${this.shape(
        this.body(outline, thickness, { holes: options.holes }),
      )},$,.${type}.)`,
    )
    this.contained.push(covering)
    return covering
  }

  /** An opening cut through `host` over `outline`, from below `bottom` up. */
  voidThrough(host: number, outline: Vec2[], bottom: number, depth: number) {
    const placement = this.placement([0, 0, bottom])
    const opening = this.add(
      `IFCOPENINGELEMENT(${this.guid()},$,'Opening',$,$,#${placement},#${this.shape(this.body(outline, depth))},$,.OPENING.)`,
    )
    this.add(`IFCRELVOIDSELEMENT(${this.guid()},$,$,$,#${host},#${opening})`)
    return opening
  }

  furnishing(at: Vec2, size = 0.5) {
    const placement = this.placement([at[0], at[1], 0])
    const half = size / 2
    const furnishing = this.add(
      `IFCFURNISHINGELEMENT(${this.guid()},$,'Chair',$,$,#${placement},#${this.shape(
        this.body(
          [
            [-half, -half],
            [half, -half],
            [half, half],
            [-half, half],
          ],
          size,
        ),
      )},$)`,
    )
    this.contained.push(furnishing)
    return furnishing
  }

  /** The property set a Pascal export writes: the node's id and type. */
  pascalIdentity(element: number, nodeId: string, nodeType: string) {
    const id = this.add(`IFCPROPERTYSINGLEVALUE('NodeId',$,IFCIDENTIFIER('${nodeId}'),$)`)
    const type = this.add(`IFCPROPERTYSINGLEVALUE('NodeType',$,IFCLABEL('${nodeType}'),$)`)
    const pset = this.add(`IFCPROPERTYSET(${this.guid()},$,'Pascal',$,(#${id},#${type}))`)
    this.add(`IFCRELDEFINESBYPROPERTIES(${this.guid()},$,$,$,(#${element}),#${pset})`)
  }

  toString() {
    const refs = (ids: number[]) => ids.map((id) => `#${id}`).join(',')
    return [
      'ISO-10303-21;',
      'HEADER;',
      "FILE_DESCRIPTION(('Importer regression fixture'),'2;1');",
      "FILE_NAME('fixture.ifc','2026-09-30T00:00:00',('Pascal'),('Pascal'),'','','');",
      "FILE_SCHEMA(('IFC4'));",
      'ENDSEC;',
      'DATA;',
      "#1=IFCPROJECT('0000000000000000000001',$,'Fixture',$,$,$,$,(#8),#9);",
      '#2=IFCCARTESIANPOINT((0.,0.,0.));',
      '#3=IFCDIRECTION((0.,0.,1.));',
      '#4=IFCDIRECTION((1.,0.,0.));',
      '#6=IFCAXIS2PLACEMENT3D(#2,#3,#4);',
      "#8=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,0.00001,#6,$);",
      `#9=IFCUNITASSIGNMENT((${refs(this.units)}));`,
      '#13=IFCLOCALPLACEMENT($,#6);',
      "#14=IFCSITE('0000000000000000000002',$,'Site',$,$,#13,$,$,.ELEMENT.,$,$,$,$,$);",
      "#15=IFCRELAGGREGATES('0000000000000000000003',$,$,$,#1,(#14));",
      '#22=IFCLOCALPLACEMENT(#13,#6);',
      "#23=IFCBUILDING('0000000000000000000004',$,'Building',$,$,#22,$,$,.ELEMENT.,$,$,$);",
      "#24=IFCRELAGGREGATES('0000000000000000000005',$,$,$,#14,(#23));",
      `#32=IFCLOCALPLACEMENT(#22,#${this.storeyAxis});`,
      `#33=IFCBUILDINGSTOREY('0000000000000000000006',$,'Ground',$,$,#32,$,$,.ELEMENT.,${num(this.elevation)});`,
      "#34=IFCRELAGGREGATES('0000000000000000000007',$,$,$,#23,(#33));",
      ...this.lines,
      ...(this.contained.length
        ? [
            `#${this.nextId++}=IFCRELCONTAINEDINSPATIALSTRUCTURE(${this.guid()},$,$,$,(${refs(this.contained)}),#33);`,
          ]
        : []),
      ...(this.spaces.length
        ? [`#${this.nextId++}=IFCRELAGGREGATES(${this.guid()},$,$,$,#33,(${refs(this.spaces)}));`]
        : []),
      'ENDSEC;',
      'END-ISO-10303-21;',
    ].join('\n')
  }
}

/** Four centred walls on the rectangle [0, width] × [0, depth] (centrelines). */
export function boxWalls(builder: IfcBuilder, width: number, depth: number, thickness = 0.2) {
  const corners: Vec2[] = [
    [0, 0],
    [width, 0],
    [width, depth],
    [0, depth],
  ]
  return corners.map((start, index) =>
    builder.wall({
      start,
      end: corners[(index + 1) % 4]!,
      low: -thickness / 2,
      high: thickness / 2,
    }),
  )
}

export const rectangle = (x0: number, y0: number, x1: number, y1: number): Vec2[] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
]
