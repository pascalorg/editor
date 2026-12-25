import type {
  FloorplanGeometry,
  FloorplanPoint,
  GeometryContext,
  StairNode,
  StairSegmentNode,
} from '@pascal-app/core'
import {
  buildSvgAnnularSectorPath,
  buildSvgArcPath,
  buildSvgArrowHeadPoints,
  floorplanGeometryMetadata,
  getArcPlanPoint,
  measureStairDetail,
  resolveStairArcDimensions,
  resolveStairHandrailPaths,
  resolveStairRailPaths,
  resolveStairWalkingPaths,
} from '@pascal-app/core'

import {
  buildStairDocumentation,
  resolveStairPlanDirection,
  resolveStraightStairDirectionArrow,
  stairPlanBreakStep,
} from './documentation'

import { buildFloorplanStairEntry } from './plan-entry'

/** The stair parent emits its complete cumulative segment chain. */
export function buildStairFloorplan(
  rawStair: StairNode,
  ctx: GeometryContext,
): FloorplanGeometry | null {
  const parent = ctx.parent as {
    id?: string
    type?: string
    parentId?: string | null
    position?: [number, number, number]
    rotation?: [number, number, number]
  } | null
  let stair = rawStair
  if (parent && parent.id === rawStair.destinationSurfaceId && parent.position && parent.rotation) {
    const angle = parent.rotation[1]
    const c = Math.cos(angle),
      s = Math.sin(angle)
    const [x, y, z] = rawStair.position
    stair = {
      ...rawStair,
      parentId: parent.parentId ?? null,
      position: [
        parent.position[0] + c * x + s * z,
        parent.position[1] + y,
        parent.position[2] - s * x + c * z,
      ],
      rotation: rawStair.rotation + angle,
    }
  }
  const segments = (ctx.children ?? [])
    .map((child) => ctx.resolve<StairSegmentNode>(child.id) ?? child)
    .filter(
      (child): child is StairSegmentNode =>
        child.type === 'stair-segment' && child.visible !== false,
    )
  const detail = measureStairDetail(stair, segments)
  const entry = buildFloorplanStairEntry(stair, segments, !!detail.error)
  if (!entry) return null
  if (detail.error)
    return {
      kind: 'group',
      children: [
        ...entry.hitPolygons.map(
          (polygon): FloorplanGeometry => ({
            kind: 'polygon',
            points: toFloorplanPoints(polygon),
            fill: 'none',
            stroke: '#b45309',
            strokeWidth: 0.025,
          }),
        ),
        {
          kind: 'text',
          x: stair.position[0],
          y: stair.position[2],
          text: 'Stair detail unavailable — inspect dimensions',
          fontSize: 0.15,
          fill: '#b45309',
        },
      ],
    }
  const view = ctx.viewState
  const palette = view?.palette
  const isSelected = view?.selected ?? false
  const isHighlighted = view?.highlighted ?? false
  const showSelectedChrome = isSelected || isHighlighted

  // Stair color set. Matches the legacy `stairFill` / `stairStroke` /
  // `stairAccent` / `stairTread` palette values from floorplan-panel.tsx
  // (light-theme literals). When the registry palette grows stair-
  // specific colors these can move to `palette.stair*`.
  const stairStroke = '#171717'
  const stairAccent = showSelectedChrome && palette ? palette.selectedStroke : '#171717'
  const treadStroke = showSelectedChrome ? '#2563eb' : '#262626'
  const fill = showSelectedChrome ? 'rgba(59, 130, 246, 0.08)' : 'rgba(255, 255, 255, 0.02)'

  const children: FloorplanGeometry[] = []

  // Segment footprints — straight stairs have one polygon per segment.
  // Curved / spiral kinds emit one merged hit polygon (built from the
  // sweep arc inside `buildFloorplanStairEntry.hitPolygons`).
  const stairType = stair.stairType ?? 'straight'
  if (stairType === 'straight') {
    for (const segmentEntry of entry.segments) {
      const drawn: FloorplanGeometry[] = []
      // The flight selected on its own is lit as its stair would be.
      const lit = showSelectedChrome || view?.selectedSubId === segmentEntry.segment.id
      const points = toFloorplanPoints(segmentEntry.polygon)
      drawn.push({
        kind: 'polygon',
        points,
        fill: lit ? 'rgba(59, 130, 246, 0.08)' : fill,
        fillOpacity: 1,
        stroke: stairStroke,
        strokeWidth: 0.025,
        strokeLinejoin: 'round',
        opacity: 0.9,
      })

      // Inner band — the inset outline that gives stairs the "drawn"
      // look. Same polygon as outer but rendered without fill, slightly
      // accentuated stroke.
      const innerPoints = toFloorplanPoints(segmentEntry.innerPolygon)
      drawn.push({
        kind: 'polygon',
        points: innerPoints,
        fill: 'none',
        stroke: lit && palette ? palette.selectedStroke : stairAccent,
        strokeWidth: 0.018,
        strokeLinejoin: 'round',
        opacity: lit ? 0.92 : 0.62,
      })

      // Tread bars — one per visible step inside the segment.
      // `buildFloorplanStairEntry` already returns the thickened
      // polygons; we emit them as filled polygons.
      const breakStep = stairPlanBreakStep(segmentEntry.segment.stepCount)
      for (let treadIndex = 0; treadIndex < segmentEntry.treadBars.length; treadIndex += 1) {
        if (treadIndex + 1 >= breakStep) continue
        const treadBar = segmentEntry.treadBars[treadIndex]!
        drawn.push({
          kind: 'polygon',
          points: toFloorplanPoints(treadBar),
          fill: lit ? '#2563eb' : treadStroke,
          stroke: 'none',
          opacity: lit ? 0.88 : 0.6,
        })
      }

      children.push({ kind: 'group', partId: segmentEntry.segment.id, children: drawn })
    }
  } else {
    const layout = resolveStairArcDimensions(stair, 0)
    const normalizedSweepAngle = layout.sweepAngle
    const sectorStartAngle = -stair.rotation - layout.sweepAngle / 2
    const sectorEndAngle = sectorStartAngle + layout.sweepAngle
    const visualSweep =
      Math.sign(layout.sweepAngle || 1) *
      Math.min(Math.abs(layout.sweepAngle + layout.landingSweep + layout.nosingSweep), Math.PI * 2)
    const visualSectorStartAngle = sectorStartAngle - layout.nosingSweep
    const visualSectorEndAngle = visualSectorStartAngle + visualSweep
    const stairCenter = { x: stair.position[0], y: stair.position[2] }
    const { innerRadius, outerRadius, walkingRadius: centerlineRadius } = layout

    // Stroke widths are screen pixels (paired with `vectorEffect:
    // 'non-scaling-stroke'` below). World-metre values like 0.02 would
    // render as sub-pixel — invisible at every zoom.
    const outerArcWidth = showSelectedChrome ? 2 : 1.4
    const innerArcWidth = showSelectedChrome ? 1.7 : 1.2

    // 1. Annular sector — the filled shaft footprint.
    children.push({
      kind: 'path',
      d: buildSvgAnnularSectorPath(
        stairCenter,
        innerRadius,
        outerRadius,
        visualSectorStartAngle,
        visualSectorEndAngle,
      ),
      fill,
      fillOpacity: 1,
      stroke: 'none',
      opacity: 0.92,
    })

    // 2. Outer + inner arcs.
    children.push({
      kind: 'path',
      d: buildSvgArcPath(stairCenter, outerRadius, visualSectorStartAngle, visualSectorEndAngle),
      fill: 'none',
      stroke: stairStroke,
      strokeWidth: outerArcWidth,
      vectorEffect: 'non-scaling-stroke',
    })
    children.push({
      kind: 'path',
      d: buildSvgArcPath(stairCenter, innerRadius, visualSectorStartAngle, visualSectorEndAngle),
      fill: 'none',
      stroke: stairStroke,
      strokeWidth: innerArcWidth,
      vectorEffect: 'non-scaling-stroke',
    })

    // 3. Step lines (radial spokes).
    const { stepCount, stepSweep } = layout
    const breakStep = stairPlanBreakStep(stepCount)
    for (let index = 0; index <= stepCount; index += 1) {
      if (index >= breakStep && index !== stepCount) continue
      const angle = sectorStartAngle + stepSweep * index
      const inner = getArcPlanPoint(stairCenter, innerRadius, angle)
      const outer = getArcPlanPoint(stairCenter, outerRadius, angle)
      const isLast = index === stepCount
      const isFirst = index === 0
      // Curved stairs accent both ascent portals.
      // Spiral: only the last step is accented + bolded.
      const isEmphasised = stairType === 'spiral' ? isLast : isFirst || isLast
      const stepWidth =
        stairType === 'spiral' ? (isEmphasised ? 1.8 : 1.15) : isEmphasised ? 1.5 : 1.1
      children.push({
        kind: 'line',
        x1: inner.x,
        y1: inner.y,
        x2: outer.x,
        y2: outer.y,
        stroke: stairType === 'spiral' && isLast ? stairAccent : stairStroke,
        strokeWidth: stepWidth,
        vectorEffect: 'non-scaling-stroke',
      })
    }

    // 4. Centerline dashed arc (curved kind only — spiral skips this
    // and gets a small fill-circle at the centre instead).
    if (stairType === 'curved') {
      const margin = stepSweep * 0.55
      children.push({
        kind: 'path',
        d: buildSvgArcPath(
          stairCenter,
          centerlineRadius,
          sectorStartAngle + margin,
          sectorEndAngle - margin,
        ),
        fill: 'none',
        stroke: stairAccent,
        strokeDasharray: '0.08 0.11',
        strokeWidth: 1.1,
        vectorEffect: 'non-scaling-stroke',
      })
    }

    // 5. Spiral kind only: little fill-circle at the center for the
    //    column / pole.
    if (stairType === 'spiral') {
      children.push({
        kind: 'circle',
        cx: stairCenter.x,
        cy: stairCenter.y,
        r: Math.max(innerRadius * 0.18, 0.06),
        fill,
        stroke: stairAccent,
        strokeWidth: 1.2,
        vectorEffect: 'non-scaling-stroke',
      })
    }

    // 6. Direction arrow — head only, at the upper end of the sweep.
    const direction = resolveStairPlanDirection(
      stair,
      ctx.parent?.type === 'level' ? ctx.parent.id : stair.parentId,
    )
    const arrowAngle =
      direction === 'up'
        ? sectorEndAngle + layout.landingSweep - stepSweep * 0.8
        : sectorStartAngle + stepSweep * 0.8
    const arrowPoint = getArcPlanPoint(stairCenter, centerlineRadius, arrowAngle)
    const sweepDirection = normalizedSweepAngle >= 0 ? 1 : -1
    const tangentAngle =
      arrowAngle + sweepDirection * (direction === 'up' ? Math.PI / 2 : -Math.PI / 2)
    const arrowSize = clamp(layout.width * (stairType === 'spiral' ? 0.18 : 0.16), 0.1, 0.18)
    const headPts = buildSvgArrowHeadPoints(arrowPoint, tangentAngle, arrowSize)
    children.push({
      kind: 'polygon',
      points: headPts.map((p) => [p.x, p.y] as FloorplanPoint),
      fill: stairAccent,
      stroke: 'none',
      metadata: floorplanGeometryMetadata({ annotationRole: 'stair-annotation' }),
    })
  }

  // Direction arrow — emitted by `buildFloorplanStairEntry` as a polyline
  // (the spine) plus a polygon (the head). Tells the user which way
  // "up" is at a glance. Skip for curved / spiral: those already draw
  // their own arc-aligned arrow above; `buildFloorplanStairArrow` traces
  // the stair-segment chain in straight space and produces a malformed
  // polyline once the chain is laid around an arc.
  if (stairType === 'straight' && entry.arrow) {
    const direction = resolveStairPlanDirection(
      stair,
      ctx.parent?.type === 'level' ? ctx.parent.id : stair.parentId,
    )
    const directionArrow = resolveStraightStairDirectionArrow(entry, direction)
    if (directionArrow && directionArrow.polyline.length >= 2) {
      children.push({
        kind: 'polyline',
        points: toFloorplanPoints(directionArrow.polyline),
        fill: 'none',
        stroke: stairAccent,
        strokeWidth: 0.02,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        opacity: showSelectedChrome ? 0.92 : 0.72,
        metadata: floorplanGeometryMetadata({ annotationRole: 'stair-annotation' }),
      })
    }
    if (directionArrow && directionArrow.head.length >= 3) {
      children.push({
        kind: 'polygon',
        points: toFloorplanPoints(directionArrow.head),
        fill: stairAccent,
        stroke: 'none',
        opacity: showSelectedChrome ? 0.92 : 0.72,
        metadata: floorplanGeometryMetadata({ annotationRole: 'stair-annotation' }),
      })
    }
  }

  if (isSelected) {
    const chain = (ctx.children ?? []).filter(
      (child): child is StairSegmentNode => child.type === 'stair-segment',
    )
    for (const path of resolveStairWalkingPaths(stair, chain, 0)) {
      children.push({
        kind: 'polyline',
        points: path.map(([x, , z]) => [
          stair.position[0] + x * Math.cos(stair.rotation) + z * Math.sin(stair.rotation),
          stair.position[2] - x * Math.sin(stair.rotation) + z * Math.cos(stair.rotation),
        ]),
        fill: 'none',
        stroke: '#2563eb',
        strokeWidth: 0.035,
        strokeDasharray: '0.12 0.08',
        metadata: floorplanGeometryMetadata({
          annotationRole: 'stair-annotation',
          renderPass: 'overlay',
        }),
      })
    }
  }

  const railNodes = Object.fromEntries([stair, ...ctx.children].map((node) => [node.id, node]))
  const guardPaths =
    stair.railingPath === 'continuous' ||
    stair.railingStyle === 'glass' ||
    stair.railingStyle === 'metal'
      ? resolveStairRailPaths(stair, railNodes)
      : []
  for (const path of [...guardPaths, ...resolveStairHandrailPaths(stair, railNodes)])
    children.push({
      kind: 'polyline',
      points: path.points.map(([x, , z]) => [
        stair.position[0] + x * Math.cos(stair.rotation) + z * Math.sin(stair.rotation),
        stair.position[2] - x * Math.sin(stair.rotation) + z * Math.cos(stair.rotation),
      ]),
      fill: 'none',
      stroke: stairStroke,
      strokeWidth: 0.02,
      metadata: floorplanGeometryMetadata({ annotationRole: 'stair-annotation' }),
    })
  children.push(...buildStairDocumentation(stair, entry, ctx))

  // Its handles come from its descriptors, drawn over the plan by the shared handle layer.
  return { kind: 'group', children }
}

function toFloorplanPoints(points: ReadonlyArray<{ x: number; y: number }>): FloorplanPoint[] {
  return points.map((p) => [p.x, p.y] as FloorplanPoint)
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}
