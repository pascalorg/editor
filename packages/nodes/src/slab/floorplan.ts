import {
  cutterContextNodes,
  type FloorplanGeometry,
  type FloorplanPoint,
  type GeometryContext,
  getRenderableSlabPolygon,
  hostedCutterHoles,
  isDerivedNode,
  readFloorplanContext,
  type SlabNode,
  slabPolygonContextFromGeometry,
  union,
} from '@pascal-app/core'

/**
 * Whether the plan offers the slab's outline and hole handles: only a slab the
 * user drew. A floor plate's outline (and its room-cut holes) follow the rooms
 * and walls, so its handles would edit data the reconciler owns — the 3D view
 * hides them for the same reason.
 */
export function slabOutlineEditable(node: SlabNode): boolean {
  return !node.plateRole && !isDerivedNode(node)
}

/**
 * Stage C floor-plan builder for slab. Renders the slab polygon as a
 * filled path with holes cut out; when selected, overlays themed
 * chrome (accent stroke, hatch fill) plus the full boundary editor:
 *
 *   - Vertex handles on every polygon corner (orange dots).
 *   - Midpoint `+` handles between vertices to insert a new vertex.
 *   - Edge handles along each edge so the user can drag the whole
 *     edge perpendicular.
 *   - Same three handle sets for every hole in `node.holes`, with the
 *     `holeIndex` carried in each handle's payload.
 *
 * Uses `getRenderableSlabPolygon` for the visible fill (per-edge render
 * offsets against level walls + sibling slabs), but vertex / edge /
 * midpoint handles live on the **raw** `node.polygon` — matches the
 * legacy slab boundary editor which always operates on raw data.
 */
export function buildSlabFloorplan(node: SlabNode, ctx: GeometryContext): FloorplanGeometry | null {
  const polygon = node.polygon
  if (!polygon || polygon.length < 3) return null

  const visualPolygon = getRenderableSlabPolygon(node, slabPolygonContextFromGeometry(ctx))
  if (!visualPolygon || visualPolygon.length < 3) return null

  const view = ctx.viewState
  const palette = view?.palette
  const isSelected = view?.selected ?? false
  const isHighlighted = view?.highlighted ?? false
  const showSelectedChrome = isSelected || isHighlighted

  const outer: FloorplanPoint[] = visualPolygon.map(([x, z]) => [x, z] as FloorplanPoint)

  const ring = (points: FloorplanPoint[]) => {
    const [first, ...rest] = points
    if (!first) return ''
    return [`M ${first[0]} ${first[1]}`, ...rest.map(([x, y]) => `L ${x} ${y}`), 'Z'].join(' ')
  }
  const segments: string[] = [ring(outer)]

  const holes = [...(node.holes ?? []), ...hostedCutterHoles(node, cutterContextNodes(node, ctx))]
  // As one void, whichever way each was drawn and wherever they overlap.
  for (const part of union(holes.filter((hole) => hole.length >= 3)))
    for (const hole of [part.outer, ...part.holes]) segments.push(ring(hole))

  const stroke = showSelectedChrome && palette ? palette.selectedStroke : '#475569'
  // On a sheet the slab is its edge: printed, the wash tinted every room the
  // colour of wet concrete.
  const fill = readFloorplanContext(ctx).drafting
    ? 'none'
    : showSelectedChrome
      ? '#ffffff'
      : '#cbd5e1'

  // Slab body. Uses `fillOpacity` / `strokeOpacity` independently so the
  // outline stays crisp while the fill stays translucent — zones under
  // the slab read through, and on the selected state the hatch overlay
  // (`{ kind: 'hatch' }` below) carries the visual weight without the
  // background going opaque-white.
  const children: FloorplanGeometry[] = [
    {
      kind: 'path',
      d: segments.join(' '),
      fillRule: 'evenodd',
      fill,
      fillOpacity: showSelectedChrome ? 0.45 : 0.6,
      stroke,
      strokeWidth: showSelectedChrome ? 0.04 : 0.03,
      strokeOpacity: showSelectedChrome ? 0.96 : 0.85,
    },
  ]

  // Hatch overlay on selected — same `<defs>` pattern as the wall.
  if (isSelected && palette) {
    children.push({
      kind: 'hatch',
      points: outer,
      color: palette.selectedHatch,
      opacity: 0.7,
    })
  }

  // Boundary editor — visible only when the slab is the active selection, and
  // only on a slab the user drew.
  if (isSelected && slabOutlineEditable(node)) {
    // Handles operate on the STORED polygon while the fill shows the
    // band-healed render polygon; when the two diverge (edges projected
    // onto wall faces / interior centerline seams), a dashed skeleton of the
    // stored boundary shows what the handles actually grab.
    const rawDiffersFromVisual =
      polygon.length !== visualPolygon.length ||
      polygon.some((point, index) => {
        const visual = visualPolygon[index]!
        return Math.abs(point[0] - visual[0]) > 0.005 || Math.abs(point[1] - visual[1]) > 0.005
      })
    if (rawDiffersFromVisual) {
      children.push({
        kind: 'path',
        d: ring(polygon.map(([x, z]) => [x, z] as FloorplanPoint)),
        fill: 'none',
        stroke: palette ? palette.selectedStroke : '#475569',
        strokeWidth: 0.015,
        strokeOpacity: 0.55,
        strokeDasharray: '0.08 0.06',
      })
    }
  }

  return { kind: 'group', children }
}
