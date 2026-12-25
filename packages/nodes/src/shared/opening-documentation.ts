import type {
  AnyNode,
  DoorNode,
  FloorplanGeometry,
  LevelNode,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  doorHandleStyle,
  doorOperator,
  type FloorplanSchedule,
  getDoorOpeningSize,
  getOpeningFloorDatum,
  getWallLocalFaceZ,
  isNativeDoor,
  isNativeWall,
  resolveHostedOpeningFrameDepth,
  resolveMarkDetail,
  wallSupportForNodes,
  withFloorplanGeometryMetadata,
} from '@pascal-app/core'
import {
  type ConstructionLengthProfile,
  type ConstructionLinearUnit,
  formatConstructionLength,
} from './construction-length'

type OpeningNode = DoorNode | WindowNode
type OpeningKind = OpeningNode['type']

export type OpeningConstructionType = 'framed' | 'masonry'
export type OpeningDimensionReference =
  | 'nominal'
  | 'rough-opening'
  | 'masonry-opening'
  | 'finish-opening'

export type OpeningDimensionDocumentation = {
  constructionType: OpeningConstructionType
  reference: OpeningDimensionReference
  locationPolicy: 'centerline' | 'edge-to-edge'
  width: number | null
  height: number | null
  prefix: string
  verified: boolean
}

export type OpeningFloorplanLevelData = {
  markById: ReadonlyMap<string, string>
  /** The drafted-sheet numbering, resolved on first use so the editor plan never pays for it. */
  draftingMarkById: () => ReadonlyMap<string, string>
}

type MarkResolution = {
  markById: ReadonlyMap<string, string>
  issues: readonly string[]
}

function openingLevelData(
  openings: ReadonlyArray<OpeningNode>,
  nodes: Readonly<Record<string, AnyNode>>,
  kind: OpeningKind,
): OpeningFloorplanLevelData {
  let drafted: ReadonlyMap<string, string> | undefined
  return {
    markById: resolveOpeningMarks(openings, nodes, kind).markById,
    draftingMarkById: () => {
      drafted ??= resolveOpeningMarks(openings, nodes, kind, undefined, true).markById
      return drafted
    },
  }
}

export function computeDoorFloorplanLevelData(args: {
  siblings: ReadonlyArray<DoorNode>
  nodes: Record<string, AnyNode>
}): OpeningFloorplanLevelData {
  return openingLevelData(args.siblings, args.nodes, 'door')
}

export function computeWindowFloorplanLevelData(args: {
  siblings: ReadonlyArray<WindowNode>
  nodes: Record<string, AnyNode>
}): OpeningFloorplanLevelData {
  return openingLevelData(args.siblings, args.nodes, 'window')
}

export function buildDoorFloorplanSchedule(args: {
  siblings: ReadonlyArray<DoorNode>
  nodes: Readonly<Record<string, AnyNode>>
  levelId: string
  unit: ConstructionLinearUnit
  profile?: ConstructionLengthProfile
  drafting?: boolean
}): FloorplanSchedule | null {
  if (args.siblings.length === 0) return null
  const marks = resolveOpeningMarks(
    args.siblings,
    args.nodes,
    'door',
    args.levelId,
    args.drafting === true,
  )
  return {
    id: 'doors',
    title: 'DOOR SCHEDULE',
    columns: [
      { key: 'mark', label: 'MARK', weight: 0.65 },
      { key: 'type', label: 'TYPE', weight: 1.25 },
      { key: 'size', label: 'NOMINAL SIZE', weight: 1.35 },
      { key: 'roughOpening', label: 'ROUGH OPENING', weight: 1.35 },
      { key: 'operation', label: 'OPERATION', weight: 1.35 },
      { key: 'frame', label: 'FRAME T / D', weight: 1.25 },
      { key: 'hardware', label: 'HARDWARE', weight: 1.35 },
    ],
    rows: args.siblings.map((door) => ({
      id: door.id,
      cells: {
        mark: marks.markById.get(door.id) ?? '—',
        type: door.openingKind === 'opening' ? 'Opening' : titleCase(door.doorType),
        size: formatSize(
          getDoorOpeningSize(door).width,
          getDoorOpeningSize(door).height,
          args.unit,
          args.profile ?? 'document',
        ),
        roughOpening: formatRoughOpening(door, args.unit, args.profile ?? 'document'),
        operation: doorOperation(door),
        frame: `${formatConstructionLength(door.frameThickness, args.unit, args.profile ?? 'document')} / ${formatConstructionLength(resolveHostedOpeningFrameDepth(door, args.nodes), args.unit, args.profile ?? 'document')}`,
        hardware: doorHardware(door),
      },
    })),
    issues: marks.issues,
  }
}

export function buildWindowFloorplanSchedule(args: {
  siblings: ReadonlyArray<WindowNode>
  nodes: Readonly<Record<string, AnyNode>>
  levelId: string
  unit: ConstructionLinearUnit
  profile?: ConstructionLengthProfile
  drafting?: boolean
}): FloorplanSchedule | null {
  if (args.siblings.length === 0) return null
  const marks = resolveOpeningMarks(
    args.siblings,
    args.nodes,
    'window',
    args.levelId,
    args.drafting === true,
  )
  return {
    id: 'windows',
    title: 'WINDOW SCHEDULE',
    columns: [
      { key: 'mark', label: 'MARK', weight: 0.65 },
      { key: 'type', label: 'TYPE', weight: 1.2 },
      { key: 'size', label: 'NOMINAL SIZE', weight: 1.35 },
      { key: 'roughOpening', label: 'ROUGH OPENING', weight: 1.35 },
      { key: 'sill', label: 'SILL', weight: 0.9 },
      { key: 'head', label: 'HEAD', weight: 0.9 },
      { key: 'operation', label: 'OPERATION', weight: 1.35 },
    ],
    rows: args.siblings.map((window) => {
      const center = window.position[1] + openingDatumOffset(window, args.nodes)
      const profile = args.profile ?? 'document'
      // A sunken floor puts the sill below the wall datum. Keep its sign unless it rounds to zero.
      const elevation = (metres: number) =>
        formatConstructionLength(metres, args.unit, profile).replace(/^-0"$/, '0"')
      return {
        id: window.id,
        cells: {
          mark: marks.markById.get(window.id) ?? '—',
          type: window.openingKind === 'opening' ? 'Opening' : titleCase(window.windowType),
          size: formatSize(window.width, window.height, args.unit, profile),
          roughOpening: formatRoughOpening(window, args.unit, profile),
          sill: elevation(center - window.height / 2),
          head: elevation(center + window.height / 2),
          operation: windowOperation(window),
        },
      }
    }),
    issues: marks.issues,
  }
}

/**
 * TAG SIZE — sized for the paper, not for the screen.
 *
 * These annotations are emitted in WORLD METRES and printed at the sheet's
 * drawing scale, so a size only means something once you name the scale it is
 * read at. The reference is a 1/4" = 1'-0" plan (scale 48, i.e. 48 world
 * inches per paper inch), which is what a residential floor plan is drawn at,
 * and the targets are the ones a permit sheet uses:
 *
 *   tag height   0.28 in of paper  → 0.28 × 48 / 39.3701 = 0.341 m
 *   tag stroke   0.02 in of paper  → 0.024 m
 *   mark text    0.11 in of paper  → 0.134 m, bold
 *
 * The previous values (0.32 m tall, 0.02 m stroke, 0.15 m text) drew a tag
 * that was slightly short with a hairline outline — 0.016 in of paper, under
 * half the intended weight — and text that overflowed it.
 */
const TAG_REFERENCE_SCALE = 48
const INCHES_PER_METRE = 39.37007874015748
/** Paper inches → world metres at the reference scale. */
const paperInches = (inches: number): number => (inches * TAG_REFERENCE_SCALE) / INCHES_PER_METRE

export const OPENING_TAG_HEIGHT = paperInches(0.3)
export const OPENING_TAG_STROKE_WIDTH = paperInches(0.028)
export const OPENING_TAG_FONT_SIZE = paperInches(0.125)
export const OPENING_TAG_LEADER_WIDTH = paperInches(0.012)
/** Clear distance from the wall face to the near edge of the tag. */
export const OPENING_TAG_STANDOFF = paperInches(0.16)

export function buildOpeningMarkAnnotation(
  opening: OpeningNode,
  wall: WallNode,
  levelData: OpeningFloorplanLevelData | undefined,
  {
    preferredSide = -1,
    stroke = '#334155',
    drafting = false,
  }: {
    preferredSide?: -1 | 1
    stroke?: string
    /** Sheet drafting: tag outside the exterior face, door hexagon / window ellipse, paper sizes. */
    drafting?: boolean
  } = {},
): FloorplanGeometry | null {
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const wallLength = Math.hypot(dx, dz)
  if (wallLength < 1e-6) return null

  const dirX = dx / wallLength
  const dirZ = dz / wallLength
  const normalX = -dirZ
  const normalZ = dirX
  const openingCenterX = wall.start[0] + dirX * opening.position[0]
  const openingCenterZ = wall.start[1] + dirZ * opening.position[0]
  const explicitMark = opening.mark?.trim()
  const marks = drafting ? levelData?.draftingMarkById() : levelData?.markById
  const mark = marks?.get(opening.id) ?? (explicitMark || fallbackMark(opening))

  if (!drafting) {
    const side = interiorSide(wall, preferredSide)
    // Distance from the reference line to that face: a justified wall's
    // faces are not symmetric about it.
    const halfDepth = getWallLocalFaceZ(wall, side > 0 ? 'a' : 'b') * side
    const bubbleOffset = halfDepth + 0.5
    const bubbleX = openingCenterX + normalX * bubbleOffset * side
    const bubbleZ = openingCenterZ + normalZ * bubbleOffset * side
    const bubbleWidth = Math.max(0.38, mark.length * 0.105 + 0.18)
    const bubbleHeight = 0.32
    const leaderEndOffset = bubbleOffset - bubbleHeight / 2
    return withFloorplanGeometryMetadata(
      {
        kind: 'group',
        children: [
          {
            kind: 'line',
            x1: openingCenterX + normalX * halfDepth * side,
            y1: openingCenterZ + normalZ * halfDepth * side,
            x2: openingCenterX + normalX * leaderEndOffset * side,
            y2: openingCenterZ + normalZ * leaderEndOffset * side,
            stroke,
            strokeWidth: 0.018,
          },
          {
            kind: 'rect',
            x: bubbleX - bubbleWidth / 2,
            y: bubbleZ - bubbleHeight / 2,
            width: bubbleWidth,
            height: bubbleHeight,
            rx: bubbleHeight / 2,
            ry: bubbleHeight / 2,
            fill: '#ffffff',
            stroke,
            strokeWidth: 0.02,
          },
          {
            kind: 'text',
            x: bubbleX,
            y: bubbleZ,
            text: mark,
            fontSize: 0.15,
            fill: stroke,
            fontWeight: 700,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            textAnchor: 'middle',
            dominantBaseline: 'middle',
            upright: true,
          },
        ],
      },
      { annotationRole: 'opening-mark' },
    )
  }

  // A sheet sets the tag just OUTSIDE the wall on the exterior side, the way
  // a door/window tag is drawn on a construction document. `preferredSide` is
  // the fallback when neither face is declared exterior.
  const side = exteriorSide(wall, preferredSide)
  const halfDepth = getWallLocalFaceZ(wall, side > 0 ? 'a' : 'b') * side
  const bubbleHeight = OPENING_TAG_HEIGHT
  // Monospace bold sets at roughly 0.62 em; the tag keeps 0.9 of its own
  // height as end padding so a four-character mark never touches the outline.
  const bubbleWidth = Math.max(
    bubbleHeight * 1.25,
    mark.length * OPENING_TAG_FONT_SIZE * 0.62 + bubbleHeight * 0.9,
  )
  // The tag sits just OUTSIDE the wall face on the exterior side.
  const bubbleOffset = halfDepth + OPENING_TAG_STANDOFF + bubbleHeight / 2
  const bubbleX = openingCenterX + normalX * bubbleOffset * side
  const bubbleZ = openingCenterZ + normalZ * bubbleOffset * side
  const leaderEndOffset = bubbleOffset - bubbleHeight / 2

  const children: FloorplanGeometry[] = []
  // A leader only where there is actually a gap to bridge; a leader drawn
  // under a tag that already touches the wall is just a smudge.
  if (leaderEndOffset - halfDepth > OPENING_TAG_STROKE_WIDTH) {
    children.push({
      kind: 'line',
      x1: openingCenterX + normalX * halfDepth * side,
      y1: openingCenterZ + normalZ * halfDepth * side,
      x2: openingCenterX + normalX * leaderEndOffset * side,
      y2: openingCenterZ + normalZ * leaderEndOffset * side,
      stroke,
      strokeWidth: OPENING_TAG_LEADER_WIDTH,
    })
  }
  // Door tag = hexagon, window tag = ellipse (WS3).
  children.push(
    isNativeDoor(opening)
      ? {
          kind: 'polygon',
          points: hexagonPoints(bubbleX, bubbleZ, bubbleWidth, bubbleHeight),
          fill: '#ffffff',
          stroke,
          strokeWidth: OPENING_TAG_STROKE_WIDTH,
        }
      : {
          kind: 'polygon',
          points: ellipsePoints(bubbleX, bubbleZ, bubbleWidth / 2, bubbleHeight / 2),
          fill: '#ffffff',
          stroke,
          strokeWidth: OPENING_TAG_STROKE_WIDTH,
        },
  )
  children.push({
    kind: 'text',
    x: bubbleX,
    y: bubbleZ,
    text: mark,
    fontSize: OPENING_TAG_FONT_SIZE,
    fill: stroke,
    fontWeight: 700,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    textAnchor: 'middle',
    dominantBaseline: 'middle',
    upright: true,
  })

  return withFloorplanGeometryMetadata(
    { kind: 'group', children },
    { annotationRole: 'opening-mark' },
  )
}

export function resolveOpeningDimensionDocumentation(
  opening: OpeningNode,
): OpeningDimensionDocumentation {
  const constructionType = opening.constructionType ?? 'framed'
  const requestedReference =
    constructionType === 'masonry' &&
    opening.dimensionReference === 'nominal' &&
    opening.masonryOpeningWidth !== undefined
      ? 'masonry-opening'
      : (opening.dimensionReference ?? 'nominal')

  const dimensions = openingDocumentationDimensions(opening, requestedReference)

  return {
    constructionType,
    reference: requestedReference,
    locationPolicy: constructionType === 'masonry' ? 'edge-to-edge' : 'centerline',
    width: dimensions.width,
    height: dimensions.height,
    prefix: openingDimensionPrefix(requestedReference),
    verified: requestedReference === 'nominal' || dimensions.width !== null,
  }
}

/**
 * The editor plan numbers doors 101, 102… and windows W01, W02… in sibling
 * order. A drafted sheet numbers through `resolveMarkDetail` in the editor
 * package — D101/W101 per level ordinal, clockwise from the NW-most exterior
 * wall. When no level can be resolved (a detached opening in a preview
 * context) both fall back to a local sequence so previews still label
 * something.
 */
function resolveOpeningMarks<T extends OpeningNode>(
  openings: ReadonlyArray<T>,
  nodes: Readonly<Record<string, AnyNode>>,
  kind: OpeningKind,
  explicitLevelId?: string,
  drafting = false,
): MarkResolution {
  const level = resolveLevel(openings[0], nodes, explicitLevelId)
  const markFor = drafting ? sheetMark : automaticMark
  if (drafting && level) {
    // Callers pass live sibling snapshots that may not be the objects in
    // `nodes` (mid-drag overrides, un-committed panel edits). Overlay them so
    // an explicit `mark` on the snapshot is honoured.
    const overlaid: Record<string, AnyNode> = { ...nodes }
    for (const opening of openings) overlaid[opening.id] = opening as AnyNode
    const resolution = resolveMarkDetail(overlaid, level.id as never)
    const markById = new Map<string, string>()
    for (const opening of openings) {
      const mark = resolution.marks.get(opening.id)
      if (mark) markById.set(opening.id, mark)
    }
    const issues = resolution.issues.filter((issue) => issue.startsWith(`Duplicate ${kind} `))
    // Openings the level walk did not reach (detached / hidden) still need
    // a mark so the schedule row is not blank.
    let fallbackSequence = 1
    for (const opening of openings) {
      if (markById.has(opening.id)) continue
      const explicit = opening.mark?.trim()
      markById.set(opening.id, explicit || sheetMark(kind, level.level ?? 0, fallbackSequence++))
    }
    return { markById, issues }
  }

  const markById = new Map<string, string>()
  const explicitMarks = new Map<string, string[]>()
  const used = new Set<string>()

  for (const opening of openings) {
    const mark = opening.mark?.trim()
    if (!mark) continue
    markById.set(opening.id, mark)
    used.add(mark.toLocaleUpperCase())
    const normalized = mark.toLocaleUpperCase()
    const ids = explicitMarks.get(normalized)
    if (ids) ids.push(opening.id)
    else explicitMarks.set(normalized, [opening.id])
  }

  let sequence = 1
  for (const opening of openings) {
    if (markById.has(opening.id)) continue
    let candidate = markFor(kind, level?.level ?? 0, sequence)
    while (used.has(candidate.toLocaleUpperCase())) {
      sequence++
      candidate = markFor(kind, level?.level ?? 0, sequence)
    }
    markById.set(opening.id, candidate)
    used.add(candidate.toLocaleUpperCase())
    sequence++
  }

  const issues = [...explicitMarks.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([mark, ids]) => `Duplicate ${kind} mark ${mark} (${ids.length} instances)`)

  return { markById, issues }
}

function resolveLevel(
  opening: OpeningNode | undefined,
  nodes: Readonly<Record<string, AnyNode>>,
  explicitLevelId?: string,
): LevelNode | undefined {
  const explicit = explicitLevelId ? nodes[explicitLevelId] : undefined
  if (explicit?.type === 'level') return explicit

  let current: AnyNode | undefined = opening
  const visited = new Set<string>()
  while (current?.parentId && !visited.has(current.parentId)) {
    visited.add(current.parentId)
    current = nodes[current.parentId]
    if (current?.type === 'level') return current
  }
  return
}

function automaticMark(kind: OpeningKind, level: number, sequence: number): string {
  if (kind === 'door') return String((Math.max(0, level) + 1) * 100 + sequence)
  return `W${String(sequence).padStart(2, '0')}`
}

function sheetMark(kind: OpeningKind, level: number, sequence: number): string {
  const base = (Math.max(0, level) + 1) * 100
  return `${kind === 'door' ? 'D' : 'W'}${base + sequence}`
}

function fallbackMark(opening: OpeningNode): string {
  return isNativeDoor(opening) ? 'D?' : 'W?'
}

function interiorSide(wall: WallNode, fallback: -1 | 1): -1 | 1 {
  if (wall.frontSide === 'exterior' && wall.backSide !== 'exterior') return -1
  if (wall.backSide === 'exterior' && wall.frontSide !== 'exterior') return 1
  return fallback
}

/** The face that looks outdoors — where the opening tag is drawn. */
function exteriorSide(wall: WallNode, fallback: -1 | 1): -1 | 1 {
  if (wall.frontSide === 'exterior' && wall.backSide !== 'exterior') return 1
  if (wall.backSide === 'exterior' && wall.frontSide !== 'exterior') return -1
  return fallback
}

/**
 * Window tag outline. The geometry union has no `ellipse` primitive
 * (`packages/core/src/registry/types.ts:364+`), so the ellipse is emitted as
 * a 24-gon — indistinguishable at tag size in both SVG and the vector PDF,
 * and it needs no change to the renderers.
 */
function ellipsePoints(cx: number, cy: number, rx: number, ry: number): Array<[number, number]> {
  const segments = 24
  const points: Array<[number, number]> = []
  for (let index = 0; index < segments; index++) {
    const angle = (index / segments) * Math.PI * 2
    points.push([cx + Math.cos(angle) * rx, cy + Math.sin(angle) * ry])
  }
  return points
}

/**
 * A flat-top hexagon inscribed in the tag box: the standard door-tag
 * outline. `width` is the full span, `height` the full depth.
 */
function hexagonPoints(
  cx: number,
  cy: number,
  width: number,
  height: number,
): Array<[number, number]> {
  const halfWidth = width / 2
  const halfHeight = height / 2
  const inset = Math.min(halfWidth * 0.42, halfHeight)
  return [
    [cx - halfWidth, cy],
    [cx - halfWidth + inset, cy - halfHeight],
    [cx + halfWidth - inset, cy - halfHeight],
    [cx + halfWidth, cy],
    [cx + halfWidth - inset, cy + halfHeight],
    [cx - halfWidth + inset, cy + halfHeight],
  ]
}

function formatSize(
  width: number,
  height: number,
  unit: ConstructionLinearUnit,
  profile: ConstructionLengthProfile,
): string {
  return `${formatConstructionLength(width, unit, profile)} x ${formatConstructionLength(height, unit, profile)}`
}

function formatRoughOpening(
  opening: OpeningNode,
  unit: ConstructionLinearUnit,
  profile: ConstructionLengthProfile,
): string {
  if (opening.roughOpeningWidth === undefined || opening.roughOpeningHeight === undefined) {
    return 'VERIFY'
  }
  return formatSize(opening.roughOpeningWidth, opening.roughOpeningHeight, unit, profile)
}

function openingDocumentationDimensions(
  opening: OpeningNode,
  reference: OpeningDimensionReference,
): { width: number | null; height: number | null } {
  switch (reference) {
    case 'nominal':
      return getDoorOpeningSize(opening)
    case 'rough-opening':
      return {
        width: opening.roughOpeningWidth ?? null,
        height: opening.roughOpeningHeight ?? null,
      }
    case 'masonry-opening':
      return {
        width: opening.masonryOpeningWidth ?? null,
        height: opening.masonryOpeningHeight ?? null,
      }
    case 'finish-opening':
      return {
        width: opening.finishOpeningWidth ?? null,
        height: opening.finishOpeningHeight ?? null,
      }
  }
}

function openingDimensionPrefix(reference: OpeningDimensionReference): string {
  switch (reference) {
    case 'nominal':
      return ''
    case 'rough-opening':
      return 'RO'
    case 'masonry-opening':
      return 'MO'
    case 'finish-opening':
      return 'FO'
  }
}

function doorOperation(door: DoorNode): string {
  if (door.openingKind === 'opening') return 'None'
  if (door.doorType === 'hinged')
    return `${titleCase(door.hingesSide)} / ${titleCase(door.swingDirection)}`
  if (door.doorType === 'sliding' && door.slidingStyle === 'bi-parting') return 'Bi-parting'
  if (door.doorType === 'sliding' && door.slidingStyle === 'telescopic-bi-parting')
    return 'Telescopic Bi-parting'
  if (door.doorType === 'sliding' && door.slidingStyle === 'telescopic')
    return `Telescopic ${titleCase(door.slideDirection)}`
  if (door.doorType === 'sliding' || door.doorType === 'pocket' || door.doorType === 'barn') {
    return `Slide ${titleCase(door.slideDirection)}`
  }
  return titleCase(door.doorType)
}

function doorHardware(door: DoorNode): string {
  if (door.openingKind === 'opening') return 'None'
  const hardware: string[] = []
  if (door.handle) {
    const swing = ['hinged', 'double', 'french'].includes(door.doorType)
    const labels = {
      lever: 'Lever',
      'lever-curved': 'Curved lever',
      knob: 'Knob',
      bar: 'Bar pull',
      plate: 'Plate lever',
    }
    hardware.push(swing ? labels[doorHandleStyle(door)] : 'Pull')
  }
  if (door.doorCloser) hardware.push(hardware.length ? 'closer' : 'Closer')
  if (door.panicBar) hardware.push(hardware.length ? 'panic bar' : 'Panic bar')
  if (doorOperator(door))
    hardware.push(hardware.length ? 'automatic operator' : 'Automatic operator')
  return hardware.length > 0 ? hardware.join(', ') : 'Standard'
}

function windowOperation(window: WindowNode): string {
  if (window.openingKind === 'opening') return 'None'
  if (window.windowType === 'fixed') return 'Fixed'
  if (window.windowType === 'casement') {
    return window.casementStyle === 'french'
      ? 'French casement'
      : `${titleCase(window.hingesSide)} hinge`
  }
  if (window.windowType === 'awning' || window.windowType === 'hopper') {
    return titleCase(window.awningDirection)
  }
  return titleCase(window.windowType)
}

function titleCase(value: string): string {
  return value
    .split('-')
    .map((part) => part.charAt(0).toLocaleUpperCase() + part.slice(1))
    .join(' ')
}

function openingDatumOffset(
  opening: OpeningNode,
  nodes: Readonly<Record<string, AnyNode>>,
): number {
  const wall = nodes[opening.parentId ?? '']
  return isNativeWall(wall)
    ? getOpeningFloorDatum(wall, opening, nodes) - wallSupportForNodes(wall, nodes).elevation
    : 0
}
