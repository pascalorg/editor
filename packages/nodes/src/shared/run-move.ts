import {
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  getWallEffectiveHeightForNodes,
  type HandleDragModifiers,
  type HandleEditPlan,
  isNativeWall,
  matchingPortLinks,
  type PointHandle,
  resolveConnectivityUpdates,
  setPortLink,
  type WallNode,
  withPortTopologyLinks,
} from '@pascal-app/core'
import {
  isAlignmentGuideActive,
  isGridSnapActive,
  isMagneticSnapActive,
  isUnplaced,
  jointsCannotFollow,
  middleOf,
  useAlignmentGuides,
  useEditor,
} from '@pascal-app/editor'
import type { RunWallAttachment } from '@pascal-app/editor/distribution'
import { collectGhostAlignmentCandidates, resolveGhostAlignment } from './ghost-alignment'
import { handleEdit, type NodeUpdates } from './handle-edit'
import { translateWallRun } from './wall-run-move'

type Point = [number, number, number]
type Run = AnyNode & { path: Point[]; wallAttachment?: RunWallAttachment }
type Nodes = Readonly<Record<string, AnyNode>>
type Connectivity = ReturnType<typeof analyzePortConnectivity>

/** What a kind of run has of its own when it is moved. */
type RunMove<N> = {
  /** Half its width: its outline lines up with others by its sides. */
  radius: (run: N) => number
  /** Parts that bridge the way to its joints, when it goes too far for them to follow. */
  bridge?: (
    run: N,
    path: Point[],
    joints: Connectivity,
    nodes: Nodes,
  ) => { path: Point[]; added: AnyNode[]; updates: NodeUpdates } | null
  /** Why what it is joined to cannot follow there. */
  refuse?: (updates: NodeUpdates, nodes: Nodes) => string | null
}

/** Where the pointer is on the wall a run hangs on: as high as it points, on the plan as it was. */
function onWall(
  run: Run,
  wall: WallNode,
  [x, , z]: readonly [number, number, number],
  ray: HandleDragModifiers['ray'],
  nodes: Nodes,
): Point {
  const [cx, cz] = middleOf(run.path)
  const cy = run.path.reduce((sum, point) => sum + point[1] / run.path.length, 0)
  const [ax, az] = wall.start
  const length = Math.hypot(wall.end[0] - ax, wall.end[1] - az)
  const [tx, tz] = [(wall.end[0] - ax) / length, (wall.end[1] - az) / length]
  let at: Point = [x, cy, z]
  if (ray) {
    const { origin, direction } = ray
    const toward = direction[0]! * -tz + direction[2]! * tx
    const t = ((cx - origin[0]!) * -tz + (cz - origin[2]!) * tx) / toward
    if (Math.abs(toward) > 1e-6 && t > 0)
      at = origin.map((from, axis) => from + direction[axis]! * t) as Point
  }
  // Its middle stays on the face.
  const along = Math.min(Math.max((at[0] - ax) * tx + (at[2] - az) * tz, 0), length)
  const top = getWallEffectiveHeightForNodes(wall, nodes)
  return [ax + tx * along, Math.min(Math.max(at[1], 0), top), az + tz * along]
}

/** All of it goes free of what it is joined to. */
function letGo(run: Run, data: Partial<AnyNode>, nodes: Nodes): NodeUpdates {
  const after: Record<string, AnyNode> = { ...nodes }
  const updates = new Map<string, NodeUpdates[number]>([[run.id, { id: run.id, data }]])
  for (const { port, target, targetPort } of matchingPortLinks(run, (id) => nodes[id]))
    for (const { id, data } of setPortLink(
      (id) => after[id],
      run.id,
      port,
      target,
      targetPort,
      'free',
    )) {
      after[id] = { ...after[id], ...data } as AnyNode
      updates.set(id, { id, data: { ...updates.get(id)?.data, ...data } as Partial<AnyNode> })
    }
  return [...updates.values()]
}

/**
 * The grip a run of duct or pipe moves by as a whole, in both views and from Move: what it is
 * joined to follows, and it goes nowhere that cannot. One that hangs on a wall slides on it. Alt
 * takes it alone, off its wall and its joints, exactly with the pointer.
 */
export function runMoveHandle<N extends AnyNode>(own: N, kind: RunMove<N>): PointHandle<N> {
  const id = own.id as AnyNodeId
  let level: { nodes: Nodes; run: Run; joints: Connectivity | null } | null = null
  const read = (nodes: Nodes) => {
    const run = nodes[id] as Run | undefined
    if (level?.nodes !== nodes)
      level = run
        ? { nodes, run, joints: isUnplaced(id) ? null : analyzePortConnectivity(run, nodes) }
        : null
    return level
  }
  let anchors: ReturnType<typeof collectGhostAlignmentCandidates> | null = null
  let planned: { level: unknown; key: string; edit: HandleEditPlan } | null = null
  return {
    kind: 'point',
    visible: () => false,
    planProjection: 'omit',
    placement: { position: () => [0, 0, 0] },
    apply: (initial, at, scene, modifiers) => {
      const run = initial as unknown as Run
      const nodes = scene.nodes()
      const alone = !!modifiers?.altKey
      const guides = useAlignmentGuides.getState()
      const wall = run.wallAttachment && nodes[run.wallAttachment.wallId]
      if (run.wallAttachment && isNativeWall(wall) && !alone) {
        guides.clear()
        const slid = translateWallRun(
          run.path,
          run.wallAttachment,
          wall,
          onWall(run, wall, at, modifiers?.ray, nodes),
        )
        if (slid) return { path: slid.path, wallAttachment: slid.attachment } as never
      }
      const [cx, cz] = middleOf(run.path)
      const step = !alone && isGridSnapActive() ? useEditor.getState().gridSnapStep : 0
      const snap = (by: number) => (step > 0 ? Math.round(by / step) * step : by)
      let [dx, dz] = [snap(at[0] - cx), snap(at[2] - cz)]
      if (!alone && isAlignmentGuideActive()) {
        anchors ??= collectGhostAlignmentCandidates(nodes, id, run.parentId)
        const r = kind.radius(initial)
        const xs = run.path.map(([x]) => x + dx)
        const zs = run.path.map(([, , z]) => z + dz)
        const line = resolveGhostAlignment(
          id,
          {
            minX: Math.min(...xs) - r,
            maxX: Math.max(...xs) + r,
            minZ: Math.min(...zs) - r,
            maxZ: Math.max(...zs) + r,
          },
          anchors,
        )
        if (isMagneticSnapActive()) {
          dx += line.dx
          dz += line.dz
        }
        guides.set(line.guides)
      } else guides.clear()
      return {
        path: run.path.map(([x, y, z]) => [x + dx, y, z + dz]),
        ...(run.wallAttachment && alone && { wallAttachment: undefined }),
      } as never
    },
    plan: (_initial, patch, scene, modifiers) => {
      const level = read(scene.nodes())
      const { path } = patch as Partial<Run>
      if (!level || !path) return null
      const { nodes, run, joints } = level
      const data = patch as Partial<AnyNode>
      const key = JSON.stringify([patch, !!modifiers?.altKey])
      if (planned?.level === level && planned.key === key) return planned.edit
      const work = (): HandleEditPlan => {
        if (`${path}` === `${run.path}`) return handleEdit([])
        if (modifiers?.altKey) return handleEdit(letGo(run, data, nodes))
        if (!joints?.connections.length) return handleEdit([{ id, data }])
        const bridge = run.wallAttachment
          ? null
          : kind.bridge?.(run as unknown as N, path, joints, nodes)
        if (bridge) {
          const { create = [], update = [] } = withPortTopologyLinks(nodes, {
            create: bridge.added.map((node) => ({
              node: { ...node, parentId: run.parentId } as AnyNode,
              parentId: run.parentId as AnyNodeId,
            })),
            update: [
              { id, data: { ...data, path: bridge.path } as Partial<AnyNode> },
              ...bridge.updates,
            ],
          })
          return handleEdit(
            update,
            create.map(({ node }) => node),
          )
        }
        const followers = resolveConnectivityUpdates(joints, { ...run, ...data } as AnyNode)
        if (!followers) return handleEdit([{ id, data }], [], jointsCannotFollow())
        return handleEdit([{ id, data }, ...followers], [], kind.refuse?.(followers, nodes))
      }
      const edit = work()
      planned = { level, key, edit }
      return edit
    },
  }
}
