import type { ElementLike } from '@pascal-app/core'
import {
  type AnyNode,
  type AnyNodeId,
  createElementTransformResolver,
  type FloorplanGeometry,
  type FloorplanPoint,
  type GeometryContext,
} from '@pascal-app/core'
import { elementParamSchema, partParams, rowParams } from './params'
import {
  addressOf,
  type ElementTarget,
  extent,
  resolveElementTarget,
  transformPoint,
} from './target'

type Get = (id: AnyNodeId) => AnyNode | undefined

const FILL = '#d6d3d1'
const STROKE = '#1f2937'

/** Every drawn instance with the address that selects it (none for the node itself). */
function elementInstances(node: ElementLike, get: Get) {
  const value = node.typeId ? get(node.typeId) : undefined
  const type = value?.type === 'element-type' ? value : undefined
  const parts = type?.parts?.length ? type.parts : undefined
  const instances: { subId?: string; target: ElementTarget }[] = []
  const rows = node.placements?.rows.filter((row) => !row.suppressed)
  if (!rows) {
    if (!parts) return [{ target: resolveElementTarget(node, null, get) }]
    // Parts of a composite without rows carry no row to address; they select the node.
    for (const part of parts) {
      const partValue = part.typeId ? get(part.typeId) : undefined
      const partType = partValue?.type === 'element-type' ? partValue : undefined
      instances.push({
        target: {
          node,
          part,
          type: partType,
          schema: elementParamSchema(partType, part.shape ?? partType?.shapeSource),
          params: partParams(rowParams(type, node, undefined), part, partType, undefined),
        },
      })
    }
    return instances
  }
  for (const row of rows) {
    const subIds = parts
      ? parts
          .filter((part) => !row.detachedParts?.includes(part.partId))
          .map((part) => `${node.id}#${row.placementId}/${part.partId}`)
      : [`${node.id}#${row.placementId}`]
    for (const subId of subIds)
      instances.push({ subId, target: resolveElementTarget(node, subId, get) })
  }
  return instances
}

function cross(o: FloorplanPoint, a: FloorplanPoint, b: FloorplanPoint) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
}

function convexHull(points: FloorplanPoint[]): FloorplanPoint[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const half = (input: FloorplanPoint[]) => {
    const out: FloorplanPoint[] = []
    for (const point of input) {
      while (out.length >= 2 && cross(out.at(-2)!, out.at(-1)!, point) <= 1e-12) out.pop()
      out.push(point)
    }
    return out.slice(0, -1)
  }
  return [...half(sorted), ...half([...sorted].reverse())]
}

/** The instance's box projected onto the level plan, or null when it declares no plan extents. */
function footprint(target: ElementTarget, get: Get): FloorplanPoint[] | null {
  const ranges: [number, number][] = [
    [0, 0],
    [0, 0],
    [0, 0],
  ]
  const seen = new Set<string>()
  for (const spec of target.schema) {
    if (spec.kind !== 'number' || !spec.axis || seen.has(spec.axis)) continue
    const value = target.params[spec.id] ?? spec.default
    if (typeof value !== 'number') continue
    seen.add(spec.axis)
    ranges[{ x: 0, y: 1, z: 2 }[spec.axis]] = extent(spec, value)
  }
  if (!(seen.has('x') && seen.has('z'))) return null
  // Resolve in the level's own frame: the plan is level-local, without building pose or elevation.
  const container = target.node.containedIn ? get(target.node.containedIn) : undefined
  const root =
    container &&
    ({
      ...container,
      parentId: null,
      ...('position' in container ? { position: [0, 0, 0], rotation: [0, 0, 0] } : {}),
    } as AnyNode)
  const frame = createElementTransformResolver({
    get: (id) => (root && id === root.id ? root : get(id)),
    query: () => [],
  }).resolve(addressOf(target))
  const corners: FloorplanPoint[] = []
  for (const x of ranges[0]!)
    for (const y of ranges[1]!)
      for (const z of ranges[2]!) {
        const point = transformPoint(frame, [x, y, z])
        corners.push([point[0], point[2]])
      }
  const hull = convexHull(corners)
  return hull.length >= 3 ? hull : null
}

/** One level-local footprint per drawn instance; each placement row or part selects by its address. */
export function buildElementFloorplan(
  node: ElementLike,
  ctx: GeometryContext,
): FloorplanGeometry | null {
  const get: Get = (id) => ctx.resolve(id)
  const view = ctx.viewState
  const marked = (view?.selected || view?.highlighted) ?? false
  const selectedSubId = view?.selected ? (view.selectedSubId ?? null) : null
  const children: FloorplanGeometry[] = []
  for (const { subId, target } of elementInstances(node, get)) {
    let points: FloorplanPoint[] | null
    try {
      points = footprint(target, get)
    } catch {
      // An unresolved frame (a host still loading) draws nothing rather than a wrong outline.
      points = null
    }
    if (!points) continue
    const chrome = marked && (selectedSubId === null || selectedSubId === subId)
    const polygon: FloorplanGeometry = {
      kind: 'polygon',
      points,
      fill: FILL,
      stroke: chrome && view?.palette ? view.palette.selectedStroke : STROKE,
      strokeWidth: chrome ? 0.025 : 0.015,
      opacity: 0.9,
    }
    children.push(subId ? { kind: 'group', subId, children: [polygon] } : polygon)
  }
  return children.length > 0 ? { kind: 'group', children } : null
}
