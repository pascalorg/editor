import {
  type AnyNodeId,
  area,
  distanceToBoundary,
  type FloorplanGeometry,
  type FloorplanPoint,
  floorplanGeometryMetadata,
  type GeometryContext,
  getGlazedRoofPlanLines,
  getRoofSegmentVisibleTopBounds,
  getSegmentSlopeFrame,
  polygonInteriorPoint,
  type RoofNode,
  type RoofSegmentNode,
  readFloorplanContext,
  roofPlanOverlapEntryOwns,
  subtractPolygonsFromPolygon,
  unionPolygons,
} from '@pascal-app/core'
import { fittedPlan } from '../roof-segment/fitted-plan'
import { getConicalRoofPlanFootprint, getRoofSegmentPlanLinework } from '../roof-segment/floorplan'
import { getRoofSurfaceCreases, type RoofCreaseSurface, type RoofPlane } from './roof-plan-creases'

type Pt = [number, number]
type Seg = [Pt, Pt]

/** A down-slope arrow: tail at the ridge, head toward the eave, labelled in 12ths. */
type SlopeArrow = { tail: Pt; head: Pt; pitch: string }

type SegPlan = {
  fitted?: Pt[][]
  footprint: Pt[]
  /** The visible roof edge — the footprint plus the eave / rake overhang. */
  eave: Pt[]
  /**
   * The edge the plan outlines, and the reach of its ridges, hips and
   * valleys. The editor draws the roof as the 3D shows it from above, out to
   * the eave and rake; a drafted sheet outlines the wall line and dashes the
   * overhang past it (`eave`).
   */
  outline: Pt[]
  ridges: Seg[]
  hips: Seg[]
  breaks: Seg[]
  glazing: Seg[]
  slopes: SlopeArrow[]
  /**
   * The segment's top as planes, for a form made only of planes (gable, hip,
   * shed, flat): the plan then draws its ridges, hips and valleys off the
   * unioned surface (`getRoofSurfaceCreases`) instead of `ridges` / `hips`.
   */
  surface: RoofCreaseSurface | null
}

type PlanEntry = {
  roof: RoofNode
  segment: RoofSegmentNode
  plan: SegPlan
}

/**
 * `roof-segment.pitch` is stored in DEGREES; a roof plan is annotated as the
 * rise over a 12 run. 30.256° → tan 0.5833 × 12 → 7.00 → '7:12'. Rounded to
 * the nearest half, so a modelled pitch a hair off a standard slope still
 * reads as the slope the framer will cut. Returns '' for a flat roof, which
 * has no slope to annotate.
 */
export function roofPitchLabel(pitchDeg: number): string {
  if (!Number.isFinite(pitchDeg) || pitchDeg <= 0) return ''
  const rise = Math.tan((pitchDeg * Math.PI) / 180) * 12
  if (!Number.isFinite(rise) || rise <= 0) return ''
  const rounded = Math.round(rise * 2) / 2
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}:12`
}

/**
 * One down-slope arrow per roof PLANE, in segment-local coordinates
 * (lx = width axis, lz = depth axis) — the same local space
 * `getRoofSegmentPlanLinework` returns ridges and hips in:
 *
 *   gable / gambrel   two planes falling away from the centre ridge (±lz)
 *   shed              one plane, high eave at −lz falling to +lz
 *   hip / mansard /   four planes, one off each eave
 *     dutch
 *   flat              none
 *
 * Arrows run from just off the ridge to just short of the eave so the head
 * lands inside the roof outline rather than on it.
 */
function slopeArrows(node: RoofSegmentNode): { tail: [number, number]; head: [number, number] }[] {
  const hw = Math.max(node.width, 0.01) / 2
  const hd = Math.max(node.depth, 0.01) / 2
  const along = (run: number) => ({ near: run * 0.14, far: run * 0.86 })
  switch (node.roofType) {
    case 'flat':
      return []
    case 'shed':
      // Unchanged from the linework builder: the 3D shed falls −lz → +lz.
      return [{ tail: [0, -hd * 0.55], head: [0, hd * 0.55] }]
    case 'barrel':
    case 'gable':
    case 'gambrel': {
      const z = along(hd)
      return [
        { tail: [-hw * 0.35, z.near], head: [-hw * 0.35, z.far] },
        { tail: [hw * 0.35, -z.near], head: [hw * 0.35, -z.far] },
      ]
    }
    default: {
      const z = along(hd)
      const x = along(hw)
      return [
        { tail: [0, z.near], head: [0, z.far] },
        { tail: [0, -z.near], head: [0, -z.far] },
        { tail: [x.near, 0], head: [x.far, 0] },
        { tail: [-x.near, 0], head: [-x.far, 0] },
      ]
    }
  }
}

function overlapEntry(entry: PlanEntry, ctx: GeometryContext) {
  const supportSegment =
    entry.roof.support?.kind === 'roof'
      ? ctx.resolve<RoofSegmentNode>(entry.roof.support.roofSegmentId)
      : undefined
  return {
    roofId: String(entry.roof.id),
    segmentId: String(entry.segment.id),
    supportRoofId:
      supportSegment?.type === 'roof-segment' && supportSegment.parentId
        ? String(supportSegment.parentId)
        : undefined,
    supportRoofSegmentId:
      entry.roof.support?.kind === 'roof' ? String(entry.roof.support.roofSegmentId) : undefined,
    roofType: entry.segment.roofType,
    width: entry.segment.width,
    depth: entry.segment.depth,
  }
}

/**
 * A planar form's roof planes in segment-local plan coordinates, each as
 * `[gx, gz, c]` with height `c + gx·lx + gz·lz` above the eave: every slope
 * rises at the pitch from its eave line. `null` for the forms with curved or
 * broken slopes, which keep their own linework.
 */
function localRoofPlanes(seg: RoofSegmentNode): [number, number, number][] | null {
  const hw = Math.max(seg.width, 0.01) / 2
  const hd = Math.max(seg.depth, 0.01) / 2
  const tan = getSegmentSlopeFrame(seg).tanTheta
  const towardPlusZ: [number, number, number] = [0, -tan, tan * hd]
  const towardMinusZ: [number, number, number] = [0, tan, tan * hd]
  const towardPlusX: [number, number, number] = [-tan, 0, tan * hw]
  const towardMinusX: [number, number, number] = [tan, 0, tan * hw]
  switch (seg.roofType) {
    case 'flat':
      return [[0, 0, 0]]
    case 'shed':
      // high eave at lz = −hd, falling to +hd, as the 3D builder slopes it
      return [towardPlusZ]
    case 'gable':
      return [towardPlusZ, towardMinusZ]
    case 'hip':
      return [towardPlusZ, towardMinusZ, towardPlusX, towardMinusX]
    default:
      return null
  }
}

/** A segment's footprint + ridge/hip/break/slope linework, in world plan coords. */
function buildSegPlan(roof: RoofNode, seg: RoofSegmentNode, drafting: boolean): SegPlan {
  const cosRoof = Math.cos(-roof.rotation)
  const sinRoof = Math.sin(-roof.rotation)
  const segCx = roof.position[0] + seg.position[0] * cosRoof - seg.position[2] * sinRoof
  const segCz = roof.position[2] + seg.position[0] * sinRoof + seg.position[2] * cosRoof
  const rot = -(roof.rotation + seg.rotation)
  const cos = Math.cos(rot)
  const sin = Math.sin(rot)
  const tp = (lx: number, lz: number): Pt => [
    segCx + lx * cos - lz * sin,
    segCz + lx * sin + lz * cos,
  ]
  const projected = fittedPlan(seg, tp)
  if (projected) {
    const fitted = projected.flatMap((p) => [p.outer, ...p.holes])
    if (!projected.length) {
      return {
        fitted,
        outline: [],
        footprint: [],
        eave: [],
        slopes: [],
        ridges: [],
        hips: [],
        breaks: [],
        glazing: [],
        surface: null,
      }
    }
    const largest = projected.reduce((a, b) => (area([a]) >= area([b]) ? a : b))
    const outline = largest.outer
    const slopes: SlopeArrow[] = []
    if (seg.pitch > 0) {
      const [x, z] = polygonInteriorPoint({ polygon: outline, holes: largest.holes }, true)
      const length = Math.min(0.85, distanceToBoundary([largest], [x, z]) * 0.8)
      if (length > 0.12)
        slopes.push({
          tail: [x + sin * length, z - cos * length],
          head: [x - sin * length, z + cos * length],
          pitch: drafting ? roofPitchLabel(seg.pitch) : '',
        })
    }
    return {
      fitted,
      outline,
      footprint: outline,
      eave: outline,
      slopes,
      ridges: [],
      hips: [],
      breaks: [],
      glazing: [],
      surface: null,
    }
  }
  const hw = Math.max(seg.width, 0.01) / 2
  const hd = Math.max(seg.depth, 0.01) / 2
  const conical = seg.roofType === 'conical'
  // The drip edge: core's own visible-top bounds, which add the horizontal
  // component of `overhang` (plus half the wall thickness and, on the sloped
  // faces, the shingle projection) to the footprint on each side.
  const edge = getRoofSegmentVisibleTopBounds(seg)
  // In the editor a line that ends on the wall line runs on to the eave or
  // rake, as the 3D's hips, ridges and slope breaks do.
  const toEdge = (v: number, half: number, min: number, max: number) =>
    Math.abs(v - half) < 1e-6 ? max : Math.abs(v + half) < 1e-6 ? min : v
  const reach = drafting || conical ? null : edge
  const mapSeg = (s: readonly [readonly [number, number], readonly [number, number]]): Seg =>
    s.map(([lx, lz]) =>
      reach
        ? tp(toEdge(lx, hw, reach.minX, reach.maxX), toEdge(lz, hd, reach.minZ, reach.maxZ))
        : tp(lx, lz),
    ) as Seg
  const lw = getRoofSegmentPlanLinework(seg)
  const footprint = conical
    ? getConicalRoofPlanFootprint(seg).map(([x, z]) => tp(x, z))
    : [tp(-hw, -hd), tp(hw, -hd), tp(hw, hd), tp(-hw, hd)]
  const eave = [
    tp(edge.minX, edge.minZ),
    tp(edge.maxX, edge.minZ),
    tp(edge.maxX, edge.maxZ),
    tp(edge.minX, edge.maxZ),
  ]
  const outline = reach ? eave : footprint
  const ridges = lw.ridges.map(mapSeg)
  const hips = lw.hips.map(mapSeg)
  const breaks = lw.breaks.map(mapSeg)
  const glazing = getGlazedRoofPlanLines(seg).map(([a, b]): Seg => [tp(a[0], a[1]), tp(b[0], b[1])])
  const local = localRoofPlanes(seg)
  // Heights in the roof's level frame, so the planes of two roofs side by side
  // compare. The planes run on past the wall line, as the overhang does.
  const base = roof.position[1] + seg.position[1] + seg.wallHeight
  const surface: RoofCreaseSurface | null = local
    ? {
        roofId: String(roof.id),
        footprint: outline,
        planes: local.map(([gx, gz, c0]): RoofPlane => {
          const a = gx * cos - gz * sin
          const b = gx * sin + gz * cos
          return { a, b, c: base + c0 - a * segCx - b * segCz }
        }),
      }
    : null
  if (!drafting) {
    const slopes = lw.slope
      ? [
          {
            tail: tp(lw.slope.tail[0], lw.slope.tail[1]),
            head: tp(lw.slope.head[0], lw.slope.head[1]),
            pitch: '',
          },
        ]
      : []
    return { footprint, eave, outline, ridges, hips, breaks, glazing, slopes, surface }
  }
  const pitch = seg.roofType === 'barrel' ? '' : roofPitchLabel(seg.pitch)
  return {
    footprint,
    eave,
    outline,
    ridges,
    hips,
    breaks,
    glazing,
    surface,
    slopes: slopeArrows(seg).map((arrow) => ({
      tail: tp(arrow.tail[0], arrow.tail[1]),
      head: tp(arrow.head[0], arrow.head[1]),
      pitch,
    })),
  }
}

function pointInPolygon(point: Pt, polygon: Pt[]): boolean {
  let inside = false
  for (let index = 0, previous = polygon.length - 1; index < polygon.length; previous = index++) {
    const [x, y] = polygon[index]!
    const [px, py] = polygon[previous]!
    if (y > point[1] === py > point[1]) continue
    const crossingX = ((px - x) * (point[1] - y)) / (py - y) + x
    if (point[0] < crossingX) inside = !inside
  }
  return inside
}

function segmentIntersectionParameter(line: Seg, edge: Seg): number | null {
  const lineX = line[1][0] - line[0][0]
  const lineY = line[1][1] - line[0][1]
  const edgeX = edge[1][0] - edge[0][0]
  const edgeY = edge[1][1] - edge[0][1]
  const determinant = lineX * edgeY - lineY * edgeX
  if (Math.abs(determinant) <= 1e-9) return null
  const offsetX = edge[0][0] - line[0][0]
  const offsetY = edge[0][1] - line[0][1]
  const lineT = (offsetX * edgeY - offsetY * edgeX) / determinant
  const edgeT = (offsetX * lineY - offsetY * lineX) / determinant
  return lineT > 1e-9 && lineT < 1 - 1e-9 && edgeT >= -1e-9 && edgeT <= 1 + 1e-9 ? lineT : null
}

function clipLineByCutters(line: Seg, cutters: Pt[][]): Seg[] {
  const parameters = [0, 1]
  for (const cutter of cutters) {
    for (let index = 0; index < cutter.length; index++) {
      const parameter = segmentIntersectionParameter(line, [
        cutter[index]!,
        cutter[(index + 1) % cutter.length]!,
      ])
      if (parameter !== null) parameters.push(parameter)
    }
  }
  parameters.sort((a, b) => a - b)

  const dx = line[1][0] - line[0][0]
  const dy = line[1][1] - line[0][1]
  const result: Seg[] = []
  for (let index = 0; index < parameters.length - 1; index++) {
    const startT = parameters[index]!
    const endT = parameters[index + 1]!
    if (endT - startT <= 1e-9) continue
    const midT = (startT + endT) / 2
    const midpoint: Pt = [line[0][0] + dx * midT, line[0][1] + dy * midT]
    if (cutters.some((cutter) => pointInPolygon(midpoint, cutter))) continue
    result.push([
      [line[0][0] + dx * startT, line[0][1] + dy * startT],
      [line[0][0] + dx * endT, line[0][1] + dy * endT],
    ])
  }
  return result
}

/**
 * Roof-level floor-plan builder. Draws the whole merged-roof plan: the
 * unioned silhouette and every segment's ridge/hip/break linework. The
 * segment builder keeps only its hit-target / selection chrome.
 *
 * Composition uses the floor plan's negated-rotation convention
 * (segment-local → roof-local → plan). `unionPolygons` returns one ring per
 * disjoint group, so non-touching segments each keep their own outline. The
 * group is decorative (`pointerEvents: 'none'`) — clicks fall through to the
 * segment hit-targets.
 */
export function buildRoofFloorplan(node: RoofNode, ctx: GeometryContext): FloorplanGeometry | null {
  const segments = ctx.children.filter((c): c is RoofSegmentNode => c.type === 'roof-segment')
  if (segments.length === 0) return null
  // Eave outlines, an arrow per plane, pitch tags and the 'roof-plan' role are
  // sheet drafting; the editor plan keeps its outline, linework and one arrow.
  const drafting = readFloorplanContext(ctx).drafting

  const entries: PlanEntry[] = segments.map((segment) => ({
    roof: node,
    segment,
    plan: buildSegPlan(node, segment, drafting),
  }))
  for (const sibling of ctx.siblings) {
    if (sibling.type !== 'roof') continue
    for (const childId of sibling.children ?? []) {
      const segment = ctx.resolve<RoofSegmentNode>(childId as AnyNodeId)
      if (segment?.type !== 'roof-segment') continue
      entries.push({ roof: sibling, segment, plan: buildSegPlan(sibling, segment, drafting) })
    }
  }

  const currentEntries = entries.filter((entry) => entry.roof.id === node.id)
  const owningCandidates = (entry: PlanEntry) =>
    entries.filter((candidate) => {
      if (candidate.segment.id === entry.segment.id) return false
      if (candidate.segment.roofType === 'shed') return false
      return roofPlanOverlapEntryOwns(overlapEntry(candidate, ctx), overlapEntry(entry, ctx))
    })
  // Fitted planes already have their valleys and openings cut. Outlining
  // each piece retains the internal joins and any separate islands.
  const fittedRings = currentEntries.flatMap(({ plan }) => plan.fitted ?? [])
  const visiblePlans = currentEntries.map((entry) => {
    if (entry.plan.fitted)
      return { plan: entry.plan, cutters: [], outlines: [], eaves: [], hasOverhang: false }
    const cutters = owningCandidates(entry).map((candidate) => candidate.plan.outline)
    return {
      plan: entry.plan,
      cutters,
      outlines: subtractPolygonsFromPolygon(entry.plan.outline, cutters) as Pt[][],
      eaves: subtractPolygonsFromPolygon(entry.plan.eave, cutters) as Pt[][],
      /** True when the drip edge is far enough outside the wall line to draw. */
      hasOverhang:
        drafting && polygonSpread(entry.plan.eave) - polygonSpread(entry.plan.footprint) > 0.04,
    }
  })
  const rings = unionPolygons(visiblePlans.flatMap(({ outlines }) => outlines)) as Pt[][]
  rings.push(...fittedRings)
  if (rings.length === 0) return null
  const eaveRings = unionPolygons(
    visiblePlans.flatMap(({ eaves, hasOverhang }) => (hasOverhang ? eaves : [])),
  ) as Pt[][]

  const view = ctx.viewState
  const palette = view?.palette
  const showSelectedChrome = (view?.selected ?? false) || (view?.highlighted ?? false)
  const ink = showSelectedChrome && palette ? palette.selectedStroke : '#111111'
  const eaveWidth = showSelectedChrome ? 0.04 : 0.03
  const ridgeWidth = showSelectedChrome ? 0.05 : 0.038
  const hipWidth = showSelectedChrome ? 0.04 : 0.026
  const overhangWidth = showSelectedChrome ? 0.03 : 0.022

  // Drafted, two strata: the REFERENCE a floor plan always carries (the dashed
  // overhang line — the roof flying past the walls) and the ROOF PLAN
  // proper (outline, ridges, hips, arrows, pitches), which is the
  // 'roof-plan' annotation — off over a floor plan until the Roof plan
  // layer is on, the roof is selected, or the sheet IS the roof plan.
  const reference: FloorplanGeometry[] = []
  const children: FloorplanGeometry[] = []
  type RoofLineKind = 'ridge' | 'hip' | 'valley' | 'break'
  const pushLine = (a: Pt, b: Pt, width: number, roofLine?: RoofLineKind) => {
    const metadata = roofLine
      ? drafting && !showSelectedChrome
        ? { ...floorplanGeometryMetadata({ annotationRole: 'roof-plan' }), roofLine }
        : { roofLine }
      : undefined
    children.push({
      kind: 'line',
      x1: a[0],
      y1: a[1],
      x2: b[0],
      y2: b[1],
      stroke: ink,
      strokeWidth: width,
      strokeLinecap: 'round',
      pointerEvents: 'none',
      ...(metadata ? { metadata } : {}),
    })
  }

  // The drip edge — the roof's actual outer boundary, overhang included —
  // drawn DASHED under the wall line so the two never read as one edge. This
  // is the convention every roof plan uses: solid where the roof meets the
  // structure, dashed where it flies past it.
  for (const ring of eaveRings) {
    if (ring.length < 3) continue
    reference.push({
      kind: 'polygon',
      points: ring.map(([x, z]) => [x, z] as FloorplanPoint),
      fill: 'none',
      stroke: ink,
      strokeWidth: overhangWidth,
      strokeDasharray: '0.28 0.16',
      strokeLinejoin: 'miter',
      pointerEvents: 'none',
    })
  }

  // Merged outline: the eave and rake in the editor, the wall line on a sheet.
  for (const ring of rings) {
    if (ring.length < 3) continue
    children.push({
      kind: 'polygon',
      points: ring.map(([x, z]) => [x, z] as FloorplanPoint),
      fill: 'none',
      stroke: ink,
      strokeWidth: eaveWidth,
      strokeLinejoin: 'miter',
      pointerEvents: 'none',
    })
  }

  // Selected or moved, the wall line each segment stands on: whether the roof sits on the walls'
  // centre lines (a selected segment draws its own).
  if (!drafting && palette && ((view?.moving ?? false) || showSelectedChrome)) {
    for (const { plan } of visiblePlans) {
      if (plan.fitted) continue
      children.push({
        kind: 'polygon',
        points: plan.footprint.map(([x, z]) => [x, z] as FloorplanPoint),
        fill: 'none',
        stroke: palette.selectedStroke,
        strokeWidth: 0.035,
        strokeLinejoin: 'miter',
        pointerEvents: 'none',
      })
    }
  }

  // Ridges, hips and valleys of the planar segments, off the surface they make
  // together with this level's other roofs: a wing's ridge runs on until it
  // meets the main roof's slope, and a valley runs where the two slopes meet.
  // The curved and broken forms are not in that surface: where one owns an
  // overlap it cuts these lines as before.
  const planarEntries = entries.filter((entry) => entry.plan.surface)
  const curvedCutters = (entry: PlanEntry) =>
    owningCandidates(entry)
      .filter((candidate) => !candidate.plan.surface)
      .map((candidate) => candidate.plan.outline)
  for (const crease of getRoofSurfaceCreases(planarEntries.map((entry) => entry.plan.surface!))) {
    if (crease.roofId !== String(node.id)) continue
    const [i, k] = crease.between
    const cutters = [
      ...curvedCutters(planarEntries[i]!),
      ...(k === i ? [] : curvedCutters(planarEntries[k]!)),
    ]
    const width = crease.kind === 'ridge' ? ridgeWidth : hipWidth
    for (const visible of clipLineByCutters([crease.from, crease.to], cutters))
      pushLine(visible[0], visible[1], width, crease.kind)
  }

  for (const { plan, cutters } of visiblePlans) {
    for (const line of plan.glazing) {
      for (const visible of clipLineByCutters(line, cutters))
        pushLine(visible[0], visible[1], hipWidth)
    }
    // A planar segment's ridges and hips were drawn off the shared surface above.
    if (!plan.surface) {
      for (const line of plan.breaks) {
        for (const visible of clipLineByCutters(line, cutters)) {
          pushLine(visible[0], visible[1], hipWidth, 'break')
        }
      }
      for (const line of plan.hips) {
        for (const visible of clipLineByCutters(line, cutters)) {
          pushLine(visible[0], visible[1], hipWidth, 'hip')
        }
      }
      for (const line of plan.ridges) {
        for (const visible of clipLineByCutters(line, cutters)) {
          pushLine(visible[0], visible[1], ridgeWidth, 'ridge')
        }
      }
    }

    // One down-slope arrow per roof plane, each tagged with the pitch in
    // 12ths — the annotation a roof plan is read for. The arrow points the
    // way water runs; the tag is the number the framer cuts to.
    for (const slope of plan.slopes) {
      const visibleSlope = clipLineByCutters([slope.tail, slope.head], cutters).at(-1)
      if (!visibleSlope) continue
      const [visibleTail, visibleHead] = visibleSlope
      const dx = visibleHead[0] - visibleTail[0]
      const dz = visibleHead[1] - visibleTail[1]
      const len = Math.hypot(dx, dz) || 1
      const ux = dx / len
      const uz = dz / len
      const headLen = Math.min(0.22, len * 0.4)
      const wing = headLen * 0.6
      pushLine(visibleTail, visibleHead, hipWidth)
      children.push({
        kind: 'polyline',
        points: [
          [visibleHead[0] - headLen * ux - wing * uz, visibleHead[1] - headLen * uz + wing * ux],
          [visibleHead[0], visibleHead[1]],
          [visibleHead[0] - headLen * ux + wing * uz, visibleHead[1] - headLen * uz - wing * ux],
        ],
        stroke: ink,
        strokeWidth: hipWidth,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        pointerEvents: 'none',
      })
      if (!slope.pitch || len < PITCH_LABEL_MIN_RUN) continue
      // Set beside the shaft, clear of it, at the arrow's midpoint. The
      // perpendicular is chosen so the tag always sits ABOVE its arrow (and
      // to its right where the arrow runs vertically), so opposing slopes of
      // the same roof do not put their tags on opposite sides.
      let px = uz
      let pz = -ux
      if (pz > 1e-6 || (Math.abs(pz) <= 1e-6 && px < 0)) {
        px = -px
        pz = -pz
      }
      const mx = (visibleTail[0] + visibleHead[0]) / 2 + px * PITCH_LABEL_OFFSET
      const mz = (visibleTail[1] + visibleHead[1]) / 2 + pz * PITCH_LABEL_OFFSET
      // Each pitch tag sits in its own group so downstream sheet layout never
      // merges adjacent slope labels (e.g. a hip roof) into one stacked block.
      children.push({
        kind: 'group',
        children: [
          {
            kind: 'text',
            x: mx,
            y: mz,
            text: slope.pitch,
            fontSize: PITCH_LABEL_FONT_SIZE,
            fill: ink,
            stroke: '#ffffff',
            strokeWidth: PITCH_LABEL_FONT_SIZE * 0.3,
            paintOrder: 'stroke',
            fontFamily: 'system-ui, -apple-system, sans-serif',
            fontWeight: 600,
            textAnchor: 'middle',
            dominantBaseline: 'central',
            upright: true,
            metadata: floorplanGeometryMetadata({ annotationRole: 'roof-pitch' }),
          },
        ],
      })
    }
  }

  if (!drafting) return children.length > 0 ? { kind: 'group', children } : null
  if (reference.length === 0 && children.length === 0) return null
  // A selected / highlighted roof shows its plan whatever the layer says —
  // the user is looking at the roof.
  const plan: FloorplanGeometry = showSelectedChrome
    ? { kind: 'group', children }
    : {
        kind: 'group',
        children,
        metadata: floorplanGeometryMetadata({ annotationRole: 'roof-plan' }),
      }
  return { kind: 'group', children: children.length > 0 ? [...reference, plan] : reference }
}

/** Longest edge of a polygon's bounding box — how the overhang test compares. */
function polygonSpread(polygon: Pt[]): number {
  if (polygon.length === 0) return 0
  const xs = polygon.map(([x]) => x)
  const zs = polygon.map(([, z]) => z)
  return Math.max(...xs) - Math.min(...xs) + (Math.max(...zs) - Math.min(...zs))
}

const PITCH_LABEL_FONT_SIZE = 0.22
const PITCH_LABEL_OFFSET = 0.24
/** Below this arrow length the tag would sit on top of its own arrowhead. */
const PITCH_LABEL_MIN_RUN = 0.6
