import {
  type AnyNodeId,
  type FloorplanGeometry,
  floorplanGeometryMetadata,
  type GeometryContext,
  isNativeSlab,
  polygonInteriorPoint,
  type RoomVolumeResult,
  readFloorplanContext,
  roomFloorElevationOffset,
  type SlabNode,
  type ZoneNode,
} from '@pascal-app/core'
import {
  type ConstructionLengthProfile,
  formatConstructionLength,
} from '../shared/construction-length'
import { buildRoomClearDimensions } from './room-clear-dimensions'
import { owningUnitForZone } from './unit-membership'

/**
 * Stage C floor-plan builder for zone. Zones are colored polygons.
 *
 * The zone's `name` renders as a centered text label at the polygon's
 * interior label point. The registry layer sorts zones before every
 * other kind so the label + polygon sit *under* walls / slabs /
 * furniture in the SVG document order (= z-order).
 */
export function buildZoneFloorplan(node: ZoneNode, ctx: GeometryContext): FloorplanGeometry | null {
  const volume = (ctx.levelData as Map<string, RoomVolumeResult | null> | undefined)?.get(node.id)
  const footprint = volume?.footprint ?? [{ outer: node.polygon, holes: node.holes ?? [] }]
  const main = footprint[0]
  if (!main || main.outer.length < 3) return null

  const view = ctx.viewState
  const floorplanContext = readFloorplanContext(ctx)
  const isSelected = view?.selected ?? false
  const isHighlighted = view?.highlighted ?? false
  const showSelectedChrome = isSelected || isHighlighted

  // Sheets supply their own tags. Keep the same footprint in the invisible collection.
  const outlines: FloorplanGeometry[] = footprint.map(({ outer, holes }) =>
    holes.length
      ? {
          kind: 'path',
          d: [outer, ...holes]
            .map((r) => r.map(([x, y], i) => `${i ? 'L' : 'M'} ${x} ${y}`).join(' ') + ' Z')
            .join(' '),
          fillRule: 'evenodd',
        }
      : { kind: 'polygon', points: outer },
  )
  if (floorplanContext.drafting)
    return {
      kind: 'group',
      children: outlines.map((shape) => ({ ...shape, fill: 'none', stroke: 'none' })),
    }
  const unit = owningUnitForZone(node, ctx.resolve)
  const tintColor = unit?.color ?? node.color
  const stroke = node.color
  const focusOpacity =
    view?.focusedUnitId && !view.focusedUnitMemberIds?.includes(node.id) ? 0.35 : 1
  const isRoom = node.spaceRole === 'room'
  // On the editor canvas a pill labels every zone; the wash and drawn tags
  // come back only while a unit's membership is being painted.
  const drawnTags = !floorplanContext.roomLabelOverlay || !!view?.focusedUnitId
  const fillOpacity = !drawnTags
    ? 0
    : isRoom
      ? isSelected
        ? 0.12
        : 0.04
      : isSelected
        ? 0.28
        : 0.16

  const children: FloorplanGeometry[] = outlines.map((shape) => ({
    ...shape,
    fill: tintColor,
    fillOpacity: fillOpacity * focusOpacity,
    stroke,
    strokeWidth: showSelectedChrome ? 0.08 : 0.05,
    strokeOpacity: (showSelectedChrome ? 0.96 : 0.72) * focusOpacity,
    strokeLinejoin: 'round',
    vectorEffect: 'non-scaling-stroke',
  }))
  const [cx, cy] = polygonInteriorPoint({ polygon: main.outer, holes: main.holes })
  const name = node.name?.trim()
  if (isRoom && drawnTags) {
    children.push(
      ...buildRoomLabels(
        node,
        cx,
        cy,
        view?.unit ?? 'metric',
        floorplanContext.purpose === 'document' ? 'document' : 'editor',
        floorplanContext.metricNotation,
        stroke,
        unit?.name,
        roomFloorLift(node, ctx),
        volume?.meanClearHeight,
      ),
    )
  }
  if (isRoom && floorplanContext.automaticDimensions) {
    children.push(...buildRoomClearDimensions(node, ctx))
  }
  if (!isRoom && drawnTags && name) {
    const unitName = unit?.name.trim()
    const lines = unitName
      ? [
          { text: name, fontSize: ZONE_LABEL_FONT_SIZE, fontWeight: 500 },
          { text: unitName, fontSize: ZONE_UNIT_LABEL_FONT_SIZE, fontWeight: 600 },
        ]
      : [{ text: name, fontSize: ZONE_LABEL_FONT_SIZE, fontWeight: 500 }]
    const startY = cy - ((lines.length - 1) * ROOM_LABEL_LINE_SPACING) / 2
    lines.forEach((line, index) => {
      children.push({
        kind: 'text',
        x: cx,
        y: startY + index * ROOM_LABEL_LINE_SPACING,
        text: line.text,
        // Same constants the legacy `FLOORPLAN_ZONE_LABEL_FONT_SIZE` uses
        // (0.2 plan metres ≈ readable at typical building zooms).
        fontSize: line.fontSize,
        fill: '#ffffff',
        stroke,
        strokeWidth: line.fontSize * 0.35,
        paintOrder: 'stroke',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        fontWeight: line.fontWeight,
        textAnchor: 'middle',
        dominantBaseline: 'central',
        opacity: showSelectedChrome ? 1 : 0.92,
        upright: true,
      })
    })
  }

  return { kind: 'group', children }
}

const ZONE_LABEL_FONT_SIZE = 0.2
const ZONE_UNIT_LABEL_FONT_SIZE = 0.13
const ROOM_NAME_FONT_SIZE = 0.2
const ROOM_NUMBER_FONT_SIZE = 0.16
const ROOM_DETAIL_FONT_SIZE = 0.11
const ROOM_LABEL_LINE_SPACING = 0.18

function buildRoomLabels(
  node: ZoneNode,
  x: number,
  y: number,
  unit: 'metric' | 'imperial',
  profile: ConstructionLengthProfile,
  metricNotation: 'meters' | 'millimeters',
  color: string,
  unitName?: string,
  lift = 0,
  height = node.ceilingHeight,
): FloorplanGeometry[] {
  const lines: Array<{ text: string; fontSize: number; fontWeight: number }> = []
  const name = node.name.trim()
  if (name) lines.push({ text: name, fontSize: ROOM_NAME_FONT_SIZE, fontWeight: 700 })
  if (unitName?.trim()) {
    lines.push({ text: unitName.trim(), fontSize: ROOM_NUMBER_FONT_SIZE, fontWeight: 600 })
  }
  if (node.roomNumber) {
    lines.push({ text: node.roomNumber, fontSize: ROOM_NUMBER_FONT_SIZE, fontWeight: 600 })
  }

  const finishes = [
    node.floorFinish ? `FL: ${node.floorFinish}` : '',
    node.wallFinish ? `WL: ${node.wallFinish}` : '',
    node.ceilingFinish ? `CL: ${node.ceilingFinish}` : '',
  ].filter(Boolean)
  if (finishes.length > 0) {
    lines.push({ text: finishes.join(' · '), fontSize: ROOM_DETAIL_FONT_SIZE, fontWeight: 500 })
  }

  const roomDetails = [`CH: ${formatConstructionLength(height, unit, profile, { metricNotation })}`]
  if (node.occupancy) roomDetails.push(node.occupancy)
  lines.push({ text: roomDetails.join(' · '), fontSize: ROOM_DETAIL_FONT_SIZE, fontWeight: 500 })

  const startY = y - ((lines.length - 1) * ROOM_LABEL_LINE_SPACING) / 2
  const chip: FloorplanGeometry[] =
    Math.abs(lift) < 0.005
      ? []
      : [
          {
            kind: 'text',
            x,
            y: startY - ROOM_LABEL_LINE_SPACING,
            text: `${lift > 0 ? '+' : '−'}${formatConstructionLength(Math.abs(lift), unit, profile, { metricNotation })}`,
            fontSize: ROOM_DETAIL_FONT_SIZE,
            fill: ROOM_LIFT_COLOR,
            stroke: '#ffffff',
            strokeWidth: ROOM_DETAIL_FONT_SIZE * 0.18,
            paintOrder: 'stroke',
            fontFamily: 'system-ui, -apple-system, sans-serif',
            fontWeight: 700,
            textAnchor: 'middle',
            dominantBaseline: 'central',
            upright: true,
            metadata: floorplanGeometryMetadata({ annotationRole: 'room-label' }),
          },
        ]
  return chip.concat(
    lines.map((line, index) => ({
      kind: 'text',
      x,
      y: startY + index * ROOM_LABEL_LINE_SPACING,
      text: line.text,
      fontSize: line.fontSize,
      fill: color,
      stroke: '#ffffff',
      strokeWidth: line.fontSize * 0.18,
      paintOrder: 'stroke',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontWeight: line.fontWeight,
      textAnchor: 'middle',
      dominantBaseline: 'central',
      upright: true,
      metadata: floorplanGeometryMetadata({ annotationRole: 'room-label' }),
    })),
  )
}

// The room arrows' indigo: a raised or sunken room reads as the lift it carries.
const ROOM_LIFT_COLOR = '#6366f1'

/**
 * How far the room's floor sits above the floor it is measured from — its
 * footprint's base plate, or a mezzanine's host room — for the `+0.15` label
 * chip; 0 when the room carries no floor intent of its own.
 */
function roomFloorLift(node: ZoneNode, ctx: GeometryContext): number {
  if (node.floor?.elevation === undefined) return 0
  const lifted = (zone: ZoneNode, elevation: number) =>
    elevation + roomFloorElevationOffset(ctx.sceneNodes ?? { [zone.id]: zone }, zone.id)
  const elevation = lifted(node, node.floor.elevation)
  const baseOf = (zone: ZoneNode | undefined): number | undefined => {
    if (!zone?.parentId) return undefined
    const level = ctx.resolve(zone.parentId as AnyNodeId)
    if (!level || !('children' in level)) return undefined
    for (const id of level.children as AnyNodeId[]) {
      const plate = ctx.resolve<SlabNode>(id)
      if (isNativeSlab(plate) && plate.plateRole === 'base' && plate.zoneIds?.includes(zone.id))
        return plate.floorHeight ?? plate.elevation
    }
    return undefined
  }
  let base: number | undefined
  if (node.floor?.support === 'open' && node.hostZoneId) {
    const host = ctx.resolve<ZoneNode>(node.hostZoneId as AnyNodeId)
    base = host?.floor?.elevation === undefined ? baseOf(host) : lifted(host, host.floor.elevation)
  } else base = baseOf(node)
  return base === undefined ? 0 : Math.round((elevation - base) * 1000) / 1000
}
