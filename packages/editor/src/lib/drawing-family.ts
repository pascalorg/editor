import {
  type AnyNode,
  type AnyNodeId,
  type EditGesture,
  generateId,
  defaultI18n as i18n,
  linkPorts,
  type PlacementDefinition,
  pointInPolygon2D,
  useScene,
  withPortPlacementLinks,
} from '@pascal-app/core'
import { type drawingSnapTargets, snapDrawingPoint } from './drawing-snap'
import { type RunningGesture, runGesture } from './run-gesture'
import { clearSurfacePlanSnapFeedback } from './surface-plan-snap'

export type DrawingDefinition = Extract<
  PlacementDefinition,
  { family: 'draw-along-path' | 'draw-area' }
>
export type DrawingPoint = [number, number, number]
export type DrawingInput = {
  point: DrawingPoint
  screenY?: number
  gridStep: number
  angleSnap: boolean
  alt?: boolean
  length?: number | null
  supportElevation?: number | null
  magnetic?: boolean
  targets?: ReturnType<typeof drawingSnapTargets>
}
export type DrawingPreview = {
  points: DrawingPoint[]
  cursor: DrawingPoint | null
  nodes: AnyNode[]
  valid: boolean
  reason?: string
}
const distance = (a: DrawingPoint, b: DrawingPoint) => Math.hypot(...a.map((v, i) => v - b[i]!))
const close = (a: DrawingPoint, b: DrawingPoint) => distance(a, b) < 0.05
const plan = (p: DrawingPoint): [number, number] => [p[0], p[2]]
const area = (ring: DrawingPoint[]) =>
  Math.abs(
    ring.reduce((sum, p, i) => {
      const next = ring[(i + 1) % ring.length]!
      return sum + p[0] * next[2] - next[0] * p[2]
    }, 0),
  ) / 2

/** A single transient draft, shared by plan and canvas input. */
export function createDrawingFamilyController(args: {
  node: AnyNode
  definition: DrawingDefinition
  hole?: boolean
  onPreview: (preview: DrawingPreview | null) => void
}) {
  const { definition } = args
  let points: DrawingPoint[] = []
  let cursor: DrawingPoint | null = null
  let input: DrawingInput | null = null
  let ray: number | null = null
  let vertical = false
  let verticalOrigin: number | undefined
  let supportElevation: number | null = null
  let running: RunningGesture<DrawingInput> | null = null
  let preview: DrawingPreview | null = null
  let pending: AnyNode[] = []
  const identities: string[] = [args.node.id]
  let committed: string[] = []
  let chainStart: DrawingPoint | null = null
  const isArea = definition.family === 'draw-area'
  const seed = args.node as AnyNode & Record<string, unknown>
  const perLeg =
    definition.family === 'draw-along-path' &&
    ('start' in seed || definition.options.ends === 'ports')
  let closed = false
  const reset = () => {
    closed = false
    clearSurfacePlanSnapFeedback()
    points = []
    committed = []
    chainStart = null
    cursor = null
    ray = null
    vertical = false
    supportElevation = null
    preview = null
    args.onPreview(null)
  }
  const nodesFor = (vertices: DrawingPoint[]): AnyNode[] => {
    const context = { nodes: useScene.getState().nodes, supportElevation }
    const make = (patch: Record<string, unknown>, index = 0) => {
      identities[index] ??= generateId(seed.type)
      const node = { ...seed, ...patch, id: identities[index] } as AnyNode
      return { ...node, ...definition.placedFields?.(node, context) } as AnyNode
    }
    if (isArea) {
      const polygon = vertices.map(plan)
      if (args.hole)
        return [{ ...seed, holes: [...(seed.holes as number[][][]), polygon] } as AnyNode]
      return [
        make({
          polygon,
          ...(supportElevation !== null && !definition.placedFields
            ? { elevation: supportElevation }
            : {}),
        }),
      ]
    }
    if (Array.isArray(seed.path)) {
      const dimensions = (seed.path as number[][])[0]?.length ?? 3
      const loop =
        closed ||
        (definition.family === 'draw-along-path' &&
          definition.options.closable &&
          vertices.length > 3 &&
          close(vertices[0]!, vertices.at(-1)!))
      const path = loop && close(vertices[0]!, vertices.at(-1)!) ? vertices.slice(0, -1) : vertices
      return [
        make({
          path: path.map((p) => (dimensions === 2 ? plan(p) : p)),
          ...('closed' in seed ? { closed: loop } : {}),
        }),
      ]
    }
    return vertices.slice(1).map((end, i) =>
      make(
        {
          start: (seed.start as number[])?.length === 3 ? vertices[i] : plan(vertices[i]!),
          end: (seed.end as number[])?.length === 3 ? end : plan(end),
        },
        i,
      ),
    )
  }
  const valid = (vertices: DrawingPoint[]) => {
    if (vertices.length < (isArea ? 3 : 2)) return false
    if (isArea && area(vertices) < 0.0025) return false
    if (
      args.hole &&
      !vertices.every((p) => pointInPolygon2D(plan(p), seed.polygon as [number, number][]))
    )
      return false
    return vertices.slice(1).every((p, i) => !close(p, vertices[i]!))
  }
  const snap = (next: DrawingInput): DrawingPoint => {
    clearSurfacePlanSnapFeedback()
    const raw = next.point
    const start = points.at(-1)
    const step = next.alt ? 0 : next.gridStep
    const q = (v: number) => (step > 0 ? Math.round(v / step) * step : v)
    const y = start?.[1] ?? next.supportElevation ?? raw[1]
    if (start && vertical && !next.alt) {
      const rise =
        next.screenY != null && verticalOrigin != null
          ? (verticalOrigin - next.screenY) / 100
          : raw[1] - start[1]
      const y =
        next.length == null ? q(start[1] + rise) : start[1] + (rise < 0 ? -1 : 1) * next.length
      return [start[0], y, start[2]]
    }

    if (
      !next.alt &&
      definition.family === 'draw-along-path' &&
      definition.options.ends === 'ports'
    ) {
      const system = linkPorts(args.node)?.[0]?.system
      const ports = next.targets?.ports.filter((port) => port.system === system) ?? []
      let closest: DrawingPoint | undefined,
        distance = 0.25
      for (const port of ports) {
        const d = Math.hypot(
          port.position[0] - raw[0],
          port.position[2] - raw[2],
          raw[1] - port.position[1],
        )
        if (d < distance) {
          closest = [...port.position]
          distance = d
        }
      }
      if (closest) return closest
    }
    let result: DrawingPoint = [q(raw[0]), y, q(raw[2])]
    const caught = snapDrawingPoint(
      plan(raw),
      plan(result),
      next.alt ? undefined : next.targets,
      next.magnetic ?? false,
      {
        start: start ? plan(start) : undefined,
        angle: !next.alt && next.angleSnap,
        ray: next.alt ? null : ray,
        length: next.length,
      },
    )
    result = [caught[0], result[1], caught[1]]
    if (!next.alt) {
      const targets = chainStart ? [chainStart, ...points] : points
      const target = targets.find((p) => close(p, result))
      if (target) return [...target]
    }
    return result
  }
  const publish = () => {
    const vertices =
      cursor && (!points.length || !close(cursor, points.at(-1)!))
        ? [...points, cursor]
        : [...points]
    let nodes = nodesFor(vertices)
    let reason: string | undefined =
      vertices.length > 64
        ? i18n._({
            id: 'editor.drawing.pointLimit',
            message: 'Limit of 64 points reached. Finish the shape or remove a point.',
          })
        : undefined
    if (valid(vertices) && !reason) {
      try {
        nodes = nodes.map(
          (node) =>
            ({ ...node, ...definition.create?.(node, useScene.getState().nodes).node }) as AnyNode,
        )
        reason =
          nodes
            .map((node) => definition.validate?.(node, useScene.getState().nodes))
            .find(Boolean) ?? undefined
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error)
      }
    }
    preview = { points: [...points], cursor, nodes, valid: valid(vertices) && !reason, reason }
    args.onPreview(preview)
    return { draftNodes: preview.nodes }
  }
  const commitNode = (node: AnyNode, tx: Parameters<EditGesture<DrawingInput>['commit']>[0]) => {
    if (args.hole) {
      const current = tx.get(args.node.id) as typeof seed | undefined
      if (!current || !Array.isArray(current.holes)) return
      tx.updateNode(current.id, {
        holes: [...current.holes, points.map(plan)],
        holeMetadata: [
          ...current.holes.map(
            (_, i) => (current.holeMetadata as unknown[] | undefined)?.[i] ?? { source: 'manual' },
          ),
          { source: 'manual' },
        ],
      } as Partial<AnyNode>)
    } else tx.createNode(node)
  }
  const edit: EditGesture<DrawingInput> = {
    begin() {},
    preview(next) {
      input = next
      cursor = snap(next)
      return publish()
    },
    commit(tx) {
      if (definition.family === 'draw-along-path' && definition.options.ends === 'ports') {
        const changes = withPortPlacementLinks(useScene.getState().nodes, {
          create: pending.map((node) => ({ node, parentId: node.parentId as AnyNodeId })),
        })
        for (const op of changes.create ?? []) tx.createNode(op.node)
        for (const op of (changes as { update?: { id: AnyNodeId; data: Partial<AnyNode> }[] })
          .update ?? [])
          tx.updateNode(op.id, op.data)
      } else if (pending[0]) commitNode(pending[0], tx)
    },
    cancel: reset,
  }
  const move = (next: DrawingInput) => {
    if (!running?.active) running = runGesture(edit, { kind: 'family-draw', keepSelection: true })
    running.preview(next)
  }
  const finish = () => {
    if (perLeg) {
      const ids = [...committed]
      running?.cancel()
      running = null
      reset()
      return ids
    }
    if (!valid(points)) return []
    try {
      pending = nodesFor(points).map(
        (node) =>
          ({ ...node, ...definition.create?.(node, useScene.getState().nodes).node }) as AnyNode,
      )
      if (pending.some((node) => definition.validate?.(node, useScene.getState().nodes))) return []
    } catch {
      return []
    }
    running?.commit()
    running = null
    const ids = pending.map((n) => n.id)
    reset()
    return ids
  }
  return {
    move,
    leave() {
      if (!cursor && !input) return
      cursor = null
      input = null
      preview = preview ? { ...preview, cursor: null, nodes: [] } : null
      args.onPreview(preview)
    },
    click(next: DrawingInput, double = false) {
      if (double) return finish()
      move(next)
      const point = cursor!
      const last = points.at(-1)
      const first = chainStart ?? points[0]
      if (!isArea && last && close(point, last) && committed.length) return finish()
      if (last && close(point, last) && points.length >= (isArea ? 3 : 2)) return finish()
      if (
        first &&
        points.length >= 3 &&
        close(point, first) &&
        (isArea || (!perLeg && definition.options.closable))
      ) {
        closed = !isArea
        return finish()
      }
      if ((!last || !close(point, last)) && points.length < 64) {
        if (!points.length) supportElevation = next.supportElevation ?? next.point[1]
        points.push(point)
        verticalOrigin = next.screenY
        ray = null
        input = { ...next, length: null }
      }
      publish()
      if (perLeg && points.length === 2) {
        if (!preview?.valid) {
          points.pop()
          publish()
          return []
        }
        pending = preview.nodes
        running?.commit()
        running = null
        committed.push(...pending.map((node) => node.id))
        chainStart ??= points[0]!
        const end = points[1]!
        points = [end]
        identities[0] = generateId(seed.type)
        if (definition.options.single || (definition.options.closable && close(end, chainStart)))
          return finish()
        move({ ...next, length: null })
        return []
      }
      return []
    },
    finish,
    backspace() {
      if (committed.length) return
      points.pop()
      ray = null
      if (input) move(input)
    },
    cycleRay() {
      const start = points.at(-1)
      if (!start || !input) return
      ray =
        ((ray ??
          Math.round(
            Math.atan2(input.point[2] - start[2], input.point[0] - start[0]) / (Math.PI / 12),
          )) +
          1) %
        24
      move(input)
    },
    toggleVertical() {
      if (definition.family !== 'draw-along-path' || !definition.options.vertical) return
      vertical = !vertical
      verticalOrigin = input?.screenY
      if (input) move(input)
    },
    cancel() {
      const hadDraft = points.length > 0
      running?.cancel()
      running = null
      reset()
      return hadDraft
    },
    preview: () => preview,
  }
}
