import {
  type ActionHandle,
  type AngleHandle,
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  type CanonicalHandleDescriptor,
  DuctSegmentNode,
  defaultI18n,
  type ExtentHandle,
  type HandleEditPlan,
  isNativeWall,
  linkedPortLinks,
  type PipeSegmentNode,
  type PortConnectivity,
  resolveConnectivityUpdates,
  type SceneApi,
  TUNING,
  withPortTopologyLinks,
} from '@pascal-app/core'
import {
  detachHint,
  draggedPortFinder,
  jointsCannotFollow,
  pathPointHandles,
  triggerSFX,
} from '@pascal-app/editor'
import type { RunWallAttachment } from '@pascal-app/editor/distribution'
import { Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { activateDuctBranch, activateDuctContinuation } from '../duct-segment/continuation'
import { ductContinuationHandlePlan } from '../duct-segment/continuation-handle'
import type { DuctSegmentNode as DuctSegmentNodeType } from '../duct-segment/schema'
import { activatePipeBranch, activatePipeContinuation } from '../pipe-segment/continuation'
import { pipeContinuationHandlePlan } from '../pipe-segment/continuation-handle'
import { pipeGradeBlockedNotice, pipeUpdatesPreserveGrades } from '../pipe-segment/grade-operation'
import { planPipeRunMoveFrame } from '../pipe-segment/run-move'
import { preservePipeGrades } from '../pipe-segment/slope'
import {
  type AutoOffsetBasePatch,
  newAutoOffsetGroupId,
  readAutoOffsetTag,
  withAutoOffsetTag,
  withoutAutoOffsetTag,
} from './auto-offset-tag'
import { planRunEndCapFollowUpdates } from './automatic-run-end-cap'
import {
  detectFittingEndpoint,
  type FittingEndpoint,
  planFittingEndpointReaim,
} from './fitting-endpoint-reaim'
import { endpointLinkUpdates } from './linked-port'
import { planVerticalOffsets } from './vertical-offset'
import { refreshWallRunAttachment } from './wall-run-move'

type Point = [number, number, number]
type Nodes = Readonly<Record<string, AnyNode>>
type RunNode = AnyNode & {
  path: Point[]
  wallAttachment?: RunWallAttachment
}

const UP = new Vector3(0, 1, 0)
const ELEVATION_STANDOFF = 0.24

/** Overall run direction and midpoint (node-local). Null when the run has no length. */
export function runAxisAndCenter(run: {
  path: readonly Point[]
}): { dir: Point; center: Point } | null {
  const path = run.path
  if (path.length < 2) return null
  const a = path[0]!
  const b = path[path.length - 1]!
  let dx = b[0] - a[0]
  let dy = b[1] - a[1]
  let dz = b[2] - a[2]
  let len = Math.hypot(dx, dy, dz)
  if (len < 1e-6) {
    const c = path[1]!
    dx = c[0] - a[0]
    dy = c[1] - a[1]
    dz = c[2] - a[2]
    len = Math.hypot(dx, dy, dz)
    if (len < 1e-6) return null
  }
  return {
    dir: [dx / len, dy / len, dz / len],
    center: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2],
  }
}

function ductRadiusM(duct: DuctSegmentNodeType): number {
  return duct.shape === 'round' ? duct.diameter / 2 : Math.max(duct.width, duct.height) / 2
}

function refreshAttachment(
  run: RunNode,
  path: Point[],
  nodes: Nodes,
): RunWallAttachment | undefined {
  if (!run.wallAttachment) return undefined
  const wall = nodes[run.wallAttachment.wallId]
  return isNativeWall(wall)
    ? refreshWallRunAttachment(path, run.wallAttachment, wall)
    : run.wallAttachment
}

/** What a run must keep while one of its points moves, as a drain keeps its fall. */
type RunRule = {
  /** The path after the point moved, the rest of it brought in line; null where it cannot be. */
  settle: (path: readonly Point[], next: Point[], index: number) => Point[] | null
  holds: (nodes: Nodes, updates: Update[]) => boolean
  reason: () => string
}
type Update = { id: AnyNodeId; data: Partial<AnyNode> }
type RunConfig = { standOff: number; minY?: number; rule?: RunRule }

const SAME_PLACE = 1e-4

/** The run on the other side of a joint that was routed on its own, which keeps meeting it there. */
function jointPartnerUpdate(
  run: RunNode,
  fitting: AnyNode,
  index: number,
  path: Point[],
  nodes: Nodes,
) {
  const partnerIds = fitting.metadata?.altJoint
    ? (fitting.metadata.partnerIds as string[] | undefined)
    : undefined
  const partner = nodes[partnerIds?.find((id) => id !== run.id) ?? '']
  if (!partner || partner.type !== run.type || !('path' in partner)) return []
  const met = index === 0 ? path.at(-1)! : path[0]!
  const at = index === 0 ? (partner.path as Point[]).length - 1 : 0
  return [
    {
      id: partner.id,
      data: { path: (partner.path as Point[]).map((p, i) => (i === at ? met : p)) },
    },
  ] as Update[]
}

/** All that moves when one point of a run does: what is joined to it, its caps, and the links. */
function runPointPlan<N extends RunNode>(run: N, { rule }: RunConfig) {
  const reason = rule?.reason ?? jointsCannotFollow
  const portAt = draggedPortFinder(run)
  let read: { nodes: Nodes; connectivity: PortConnectivity } | null = null
  const reaims = new Map<number, FittingEndpoint | null>()
  return (
    initial: N,
    patch: Partial<N>,
    scene: SceneApi,
    { index, detached }: { index: number; detached: boolean },
  ): HandleEditPlan | null => {
    if (!patch.path) return null
    const nodes = scene.nodes()
    if (read?.nodes !== nodes) {
      read = { nodes, connectivity: analyzePortConnectivity(initial, nodes) }
      reaims.clear()
    }
    // The point was taken out: the others stay where they are, and what met it meets the new end.
    const gone = patch.path.length < initial.path.length
    const last = initial.path.length - 1
    const end = gone ? null : index === 0 ? 'start' : index === last ? 'end' : null
    const refuse = (path: Point[]): HandleEditPlan => ({
      changes: { create: [], update: [], delete: [] },
      writes: [[initial.id, { path } as Partial<AnyNode>]],
      drafts: [],
      reason: reason(),
      refused: true,
    })
    let path: Point[] | null = patch.path
    if (rule && !gone) path = rule.settle(initial.path, path, index)
    if (!path) return refuse(patch.path)

    let others: Update[] = []
    if (!detached) {
      if (end && !reaims.has(index))
        reaims.set(
          index,
          detectFittingEndpoint(initial.type, initial.path, index, nodes, initial.id),
        )
      const swung = reaims.get(index)
      if (swung) {
        const plan = planFittingEndpointReaim(swung, index, path[index]!)
        if (!plan) return refuse(path)
        path = plan.path
        others = [
          plan.fittingUpdate,
          ...jointPartnerUpdate(initial, swung.fitting, index, path, nodes),
        ]
      } else {
        const follow = resolveConnectivityUpdates(read.connectivity, {
          ...initial,
          path,
        } as AnyNode)
        if (!follow) return refuse(path)
        others = follow.filter(({ id }) => nodes[id])
      }
      const next = { ...initial, path } as unknown as DuctSegmentNodeType
      const ends: ('start' | 'end')[] = end ? [end] : ['start', 'end']
      const caps = ends.flatMap((at) =>
        planRunEndCapFollowUpdates(initial as unknown as DuctSegmentNodeType, next, at, nodes),
      )
      others = [...others.filter(({ id }) => !caps.some((cap) => cap.id === id)), ...caps]
    }
    const own = {
      path,
      ...(initial.wallAttachment && {
        wallAttachment: refreshAttachment(initial, path, nodes),
      }),
      ...(readAutoOffsetTag(initial) && { metadata: withoutAutoOffsetTag(initial.metadata) }),
    } as Partial<AnyNode>
    const updates: Update[] = [{ id: initial.id, data: own }, ...others]
    if (rule && !rule.holds(nodes, gone ? others : updates)) return refuse(path)
    const port = end && !detached ? portAt(path[index]!, SAME_PLACE) : null
    return {
      changes: {
        create: [],
        update: end
          ? endpointLinkUpdates(nodes, updates, initial.id, end, detached, port ?? undefined)
          : updates,
        delete: [],
      },
      writes: updates.map(({ id, data }) => [id, data] as const),
      drafts: [],
      reason: null,
      refused: false,
    }
  }
}

/** The points of a run, and on each an arrow that takes it up or down. */
function runPointHandles<N extends RunNode>(
  run: N,
  config: RunConfig,
): CanonicalHandleDescriptor<N>[] {
  const plan = runPointPlan(run, config)
  const joined = (node: N, end: 'start' | 'end', nodes: Nodes) =>
    linkedPortLinks(node, (id) => nodes[id])
      .filter(({ port }) => port === end)
      .flatMap(({ target }) => nodes[target] ?? [])
  const portNear = draggedPortFinder(run)
  const risers = run.path.map((_, index): ExtentHandle<N> => {
    const end = index === 0 ? 'start' : index === run.path.length - 1 ? 'end' : null
    const at = (node: N) => node.path[index] ?? run.path[index]!
    return {
      kind: 'extent',
      axis: 'y',
      anchor: 'min',
      field: `path.${index}.y`,
      planProjection: 'omit',
      gridSnap: true,
      min: config.minY,
      placement: {
        position: (node) => [at(node)[0], at(node)[1] + config.standOff, at(node)[2]],
      },
      currentValue: (node) => at(node)[1],
      apply: (initial, y, _scene, modifiers) => {
        const [x, , z] = at(initial)
        const port = end && !modifiers?.altKey ? portNear([x, y, z]) : null
        const point: Point = port ? [...port.position] : [x, y, z]
        return { path: initial.path.map((p, i) => (i === index ? point : p)) } as Partial<N>
      },
      plan: (initial, patch, scene, modifiers) =>
        plan(initial, patch, scene, { index, detached: !!modifiers?.altKey }),
      readout: (initial, _patch, scene, modifiers) =>
        end && joined(initial, end, scene.nodes()).length
          ? [detachHint([at(initial)[0], -0.3, at(initial)[2]], modifiers)]
          : [],
    }
  })
  return [...pathPointHandles(run, 'path', { joined, plan }), ...risers]
}

function ductElevationHandle(duct: DuctSegmentNodeType): ExtentHandle<DuctSegmentNodeType> | null {
  const axis = runAxisAndCenter(duct)
  if (!axis) return null
  const standoff = Math.max(ductRadiusM(duct) + 0.18, ELEVATION_STANDOFF)
  let planned: { nodes: Nodes; key: string; edit: HandleEditPlan } | null = null

  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    shape: 'tracker',
    field: 'elevation',
    planProjection: 'omit',
    gridSnap: true,
    min: 0,
    trackerBaseY: () => 0,
    placement: {
      position: (n) => {
        const c = runAxisAndCenter(n)?.center ?? n.path[0] ?? [0, 0, 0]
        return [c[0], c[1] + standoff, c[2]]
      },
    },
    currentValue: (n) => runAxisAndCenter(n)?.center[1] ?? n.path[0]?.[1] ?? 0,
    apply: (initial, nextY) => {
      const curY = runAxisAndCenter(initial)?.center[1] ?? initial.path[0]?.[1] ?? 0
      const dy = nextY - curY
      return {
        path: initial.path.map(([x, y, z]) => [x, y + dy, z] as Point),
      }
    },
    plan: (initial, patch, scene) => {
      const nodes = scene.nodes()
      const nextPath = patch.path
      if (!nextPath) return null
      const curY = runAxisAndCenter(initial)?.center[1] ?? initial.path[0]?.[1] ?? 0
      const nextY = runAxisAndCenter({ path: nextPath })?.center[1] ?? nextPath[0]?.[1] ?? curY
      const delta = nextY - curY
      const key = `${delta.toFixed(6)}`
      if (planned?.nodes === nodes && planned.key === key) return planned.edit

      const parentId = (initial.parentId ?? undefined) as AnyNodeId | undefined
      const existingTag = readAutoOffsetTag(initial)
      const mintedIds = (existingTag?.minted ?? []) as AnyNodeId[]
      const runBase = existingTag?.base.find((b) => b.id === (initial.id as AnyNodeId))
      const logicalPath = ((runBase?.data as { path?: Point[] } | undefined)?.path?.map(
        (p) => [...p] as Point,
      ) ?? initial.path) as Point[]
      const baseDy = existingTag?.dy ?? 0
      const dyEff = baseDy + delta

      const nodesById: Record<string, AnyNode> = { ...nodes }
      if (existingTag) {
        for (const id of mintedIds) delete nodesById[id]
        for (const b of existingTag.base) {
          const cur = nodesById[b.id]
          if (cur) nodesById[b.id] = { ...cur, ...b.data } as AnyNode
        }
      }
      const logicalDuct = DuctSegmentNode.parse({
        ...initial,
        path: logicalPath,
        metadata: withoutAutoOffsetTag(initial.metadata),
      })
      nodesById[initial.id] = logicalDuct
      const connectivity = analyzePortConnectivity(logicalDuct, nodesById)
      const profile = {
        shape: initial.shape,
        diameter: initial.diameter,
        width: initial.width,
        height: initial.height,
      }
      const shiftedPath = (d: number): Point[] =>
        logicalPath.map(([x, y, z]) => [x, Math.max(0, y + baseDy + d), z])

      const result =
        dyEff !== 0
          ? planVerticalOffsets({
              duct: logicalDuct,
              dy: dyEff,
              profile,
              connections: connectivity.connections,
              nodesById,
            })
          : null

      const followFor = (path: Point[]) =>
        resolveConnectivityUpdates(connectivity, { ...logicalDuct, path } as AnyNode)?.filter(
          (u) => nodes[u.id],
        ) ?? null

      const followUpdates =
        result?.status === 'invalid'
          ? []
          : followFor(result?.status === 'valid' ? result.plan.followPath : shiftedPath(delta))

      if (result?.status === 'invalid' || !followUpdates) {
        const lifted = DuctSegmentNode.parse({ ...logicalDuct, path: shiftedPath(delta) })
        const edit: HandleEditPlan = {
          changes: { create: [], update: [], delete: [] },
          writes: [],
          drafts: [lifted],
          reason: jointsCannotFollow(),
          refused: true,
        }
        planned = { nodes, key, edit }
        return edit
      }

      const hideIds = (ids: readonly AnyNodeId[]) =>
        ids
          .filter((id) => nodes[id])
          .map((id) => [id, { visible: false } as Partial<AnyNode>] as const)

      const basePartnerWrites = (): ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]> =>
        existingTag
          ? existingTag.base
              .filter((b) => b.id !== (initial.id as AnyNodeId) && nodes[b.id])
              .map((b) => [b.id, b.data as Partial<AnyNode>] as const)
          : []

      if (result?.status === 'valid') {
        const plan = result.plan
        const freshBase: AutoOffsetBasePatch[] = [
          { id: initial.id as AnyNodeId, data: { path: initial.path } },
          ...connectivity.connections
            .map((conn) => {
              if (conn.kind !== 'rigid-node') {
                return {
                  id: conn.nodeId,
                  data: { path: conn.startPath } as Record<string, unknown>,
                }
              }
              const start = nodesById[conn.nodeId] as Record<string, unknown> | undefined
              const data: Record<string, unknown> = { position: conn.startPosition }
              if (start?.rotation !== undefined) data.rotation = start.rotation
              if (start?.angle !== undefined) data.angle = start.angle
              return { id: conn.nodeId, data }
            })
            .filter((u) => nodes[u.id]),
        ]
        const minted = [...plan.fittings, ...plan.risers]
        const newTag = {
          group: existingTag?.group ?? newAutoOffsetGroupId(),
          dy: plan.dy,
          minted: minted.map((n) => n.id as AnyNodeId),
          base: existingTag?.base ?? freshBase,
        }
        const update = [
          {
            id: initial.id as AnyNodeId,
            data: {
              path: plan.ductPath,
              metadata:
                minted.length > 0
                  ? withAutoOffsetTag(initial.metadata, newTag)
                  : withoutAutoOffsetTag(initial.metadata),
            } as Partial<AnyNode>,
          },
          ...plan.updates.filter((u) => nodes[u.id]),
          ...followUpdates,
        ]
        const deleteIds = [
          ...mintedIds.filter((id) => nodes[id]),
          ...(plan.delete ?? []).filter((id) => nodes[id]),
        ]
        const changes = withPortTopologyLinks(nodes, {
          create: minted.map((node) => ({ node: node as AnyNode, parentId })),
          delete: deleteIds,
          update,
        })
        const edit: HandleEditPlan = {
          changes: {
            create: changes.create ?? [],
            update: changes.update ?? [],
            delete: changes.delete ?? [],
          },
          writes: [
            ...basePartnerWrites(),
            ...hideIds(deleteIds),
            ...update.map(({ id, data }) => [id, data] as const),
          ],
          drafts: minted,
          reason: null,
          refused: false,
        }
        planned = { nodes, key, edit }
        return edit
      }

      if (existingTag && dyEff === 0) {
        const update = [
          {
            id: initial.id as AnyNodeId,
            data: {
              path: logicalPath,
              metadata: withoutAutoOffsetTag(initial.metadata),
            } as Partial<AnyNode>,
          },
          ...existingTag.base
            .filter((b) => b.id !== (initial.id as AnyNodeId) && nodes[b.id])
            .map((b) => ({ id: b.id, data: b.data as Partial<AnyNode> })),
        ]
        const deleteIds = mintedIds.filter((id) => nodes[id])
        const changes = withPortTopologyLinks(nodes, { create: [], delete: deleteIds, update })
        const edit: HandleEditPlan = {
          changes: {
            create: changes.create ?? [],
            update: changes.update ?? [],
            delete: changes.delete ?? [],
          },
          writes: [...hideIds(deleteIds), ...update.map(({ id, data }) => [id, data] as const)],
          drafts: [],
          reason: null,
          refused: false,
        }
        planned = { nodes, key, edit }
        return edit
      }

      const update = [
        {
          id: initial.id as AnyNodeId,
          data: {
            path: shiftedPath(delta),
            ...(existingTag ? { metadata: withoutAutoOffsetTag(initial.metadata) } : {}),
          } as Partial<AnyNode>,
        },
        ...followUpdates,
      ]
      const edit: HandleEditPlan = {
        changes: { create: [], update, delete: [] },
        writes: [
          ...basePartnerWrites(),
          ...hideIds(mintedIds),
          ...update.map(({ id, data }) => [id, data] as const),
        ],
        drafts: [],
        reason: null,
        refused: false,
      }
      planned = { nodes, key, edit }
      return edit
    },
  }
}

function pipeElevationHandle(pipe: PipeSegmentNode): ExtentHandle<PipeSegmentNode> | null {
  const axis = runAxisAndCenter(pipe)
  if (!axis) return null
  const standoff = Math.max(pipe.diameter / 2 + 0.22, ELEVATION_STANDOFF)
  let planned: { nodes: Nodes; key: string; edit: HandleEditPlan } | null = null

  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    shape: 'tracker',
    field: 'elevation',
    planProjection: 'omit',
    gridSnap: true,
    trackerBaseY: () => 0,
    placement: {
      position: (n) => {
        const c = runAxisAndCenter(n)?.center ?? n.path[0] ?? [0, 0, 0]
        return [c[0], c[1] + standoff, c[2]]
      },
    },
    currentValue: (n) => runAxisAndCenter(n)?.center[1] ?? n.path[0]?.[1] ?? 0,
    apply: (initial, nextY) => {
      const curY = runAxisAndCenter(initial)?.center[1] ?? initial.path[0]?.[1] ?? 0
      const dy = nextY - curY
      return {
        path: initial.path.map(([x, y, z]) => [x, y + dy, z] as Point),
      }
    },
    plan: (initial, patch, scene) => {
      const nodes = scene.nodes()
      const nextPath = patch.path
      if (!nextPath) return null
      const curY = runAxisAndCenter(initial)?.center[1] ?? initial.path[0]?.[1] ?? 0
      const nextY = runAxisAndCenter({ path: nextPath })?.center[1] ?? nextPath[0]?.[1] ?? curY
      const delta = nextY - curY
      const key = `${delta.toFixed(6)}`
      if (planned?.nodes === nodes && planned.key === key) return planned.edit

      const nodesById: Record<string, AnyNode> = { ...nodes }
      const connectivity = analyzePortConnectivity(initial as AnyNode, nodesById)
      const frame = planPipeRunMoveFrame({
        pipe: initial,
        kind: { axis: 'y' },
        delta,
        connectivity,
        nodesById,
      })
      if (frame.status !== 'valid') {
        const edit: HandleEditPlan = {
          changes: { create: [], update: [], delete: [] },
          writes: [],
          drafts: frame.ghost.risers,
          reason:
            frame.status === 'blocked'
              ? defaultI18n._(pipeGradeBlockedNotice)
              : jointsCannotFollow(),
          refused: true,
        }
        planned = { nodes, key, edit }
        return edit
      }

      const parentId = (initial.parentId ?? undefined) as AnyNodeId | undefined
      const { create, delete: del, update } = frame.change
      const rawChanges =
        create.length > 0 || del.length > 0
          ? withPortTopologyLinks(nodes, {
              create: create.map((node) => ({ node, parentId })),
              delete: del.filter((id) => nodes[id]),
              update,
            })
          : { create: [], delete: [], update }
      const edit: HandleEditPlan = {
        changes: {
          create: rawChanges.create ?? [],
          update: rawChanges.update ?? [],
          delete: rawChanges.delete ?? [],
        },
        writes: [
          ...frame.hidden
            .filter((id) => nodes[id])
            .map((id) => [id, { visible: false } as Partial<AnyNode>] as const),
          ...frame.preview.map(({ id, data }) => [id, data] as const),
        ],
        drafts: frame.ghost ? [...frame.ghost.fittings, ...frame.ghost.risers] : [],
        reason: null,
        refused: false,
      }
      planned = { nodes, key, edit }
      return edit
    },
  }
}

function ductRollHandle(duct: DuctSegmentNodeType): AngleHandle<DuctSegmentNodeType> | null {
  if (duct.shape === 'round') return null
  const axis = runAxisAndCenter(duct)
  if (!axis) return null
  const radius = ductRadiusM(duct) + 0.18

  const poseFor = (n: DuctSegmentNodeType) => {
    const cur = runAxisAndCenter(n) ?? axis
    const runDir = new Vector3(...cur.dir).normalize()
    const xBase = new Vector3().crossVectors(UP, runDir)
    if (xBase.lengthSq() < 1e-8) xBase.set(1, 0, 0)
    xBase.normalize()
    const zBase = new Vector3().crossVectors(xBase, runDir).normalize()
    const a = Math.PI / 4
    const cornerDir = xBase
      .clone()
      .multiplyScalar(Math.sin(a))
      .addScaledVector(zBase, -Math.cos(a))
      .normalize()
    const zAxis = new Vector3().crossVectors(cornerDir, runDir).normalize()
    const q = new Quaternion().setFromRotationMatrix(
      new Matrix4().makeBasis(cornerDir, runDir, zAxis),
    )
    const e = new Euler().setFromQuaternion(q)
    return {
      position: [
        cur.center[0] + cornerDir.x * radius,
        cur.center[1] + cornerDir.y * radius,
        cur.center[2] + cornerDir.z * radius,
      ] as [number, number, number],
      rotation: [e.x, e.y, e.z] as [number, number, number],
      dir: cur.dir,
      center: cur.center,
    }
  }

  return {
    kind: 'angle',
    axis: 'angular',
    shape: 'rotate',
    field: 'roll',
    step: TUNING.turn.key,
    planProjection: 'omit',
    rotationAxis: (n) => (runAxisAndCenter(n) ?? axis).dir,
    rotationCenter: (n) => (runAxisAndCenter(n) ?? axis).center,
    placement: {
      position: (n) => poseFor(n).position,
      rotation: (n) => poseFor(n).rotation,
    },
    // Its roll is counted the other way about the run than the pointer's turn.
    apply: (initial, delta) => ({
      roll: initial.roll - delta,
      ...(readAutoOffsetTag(initial) ? { metadata: withoutAutoOffsetTag(initial.metadata) } : {}),
    }),
  }
}

function continuationAndBranchHandles<N extends RunNode>(
  node: N,
  sceneApi: SceneApi | undefined,
  config: {
    continuationGap: number
    continuationPlan: (
      n: N,
      endpoint: 'start' | 'end',
      nodes: Nodes,
      gap: number,
    ) => { position: Point; fittingId?: AnyNodeId } | null
    activateContinuation: (n: N, endpoint: 'start' | 'end', fittingId?: AnyNodeId) => void
    activateBranch: (n: N, segmentIndex: number, point: Point) => void
  },
): ActionHandle<N>[] {
  const handles: ActionHandle<N>[] = []
  const nodes = sceneApi?.nodes() ?? { [node.id]: node }
  for (const endpoint of ['start', 'end'] as const) {
    const plan = config.continuationPlan(node, endpoint, nodes, config.continuationGap)
    if (!plan) continue
    handles.push({
      kind: 'action',
      shape: 'corner-picker',
      role: 'quiet',
      placement: {
        position: (n, s) =>
          config.continuationPlan(n, endpoint, s.nodes(), config.continuationGap)?.position ??
          plan.position,
      },
      onActivate: (n, s) => {
        const current = config.continuationPlan(n, endpoint, s.nodes(), config.continuationGap)
        triggerSFX('sfx:item-pick')
        config.activateContinuation(n, endpoint, current?.fittingId ?? plan.fittingId)
      },
    })
  }
  for (let i = 0; i < node.path.length - 1; i++) {
    const a = node.path[i]!
    const b = node.path[i + 1]!
    if (Math.hypot(b[0] - a[0], b[2] - a[2]) < 1e-6) continue
    const mid: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]
    const segIndex = i
    handles.push({
      kind: 'action',
      shape: 'corner-picker',
      role: 'quiet',
      placement: {
        position: (n) => {
          const p0 = n.path[segIndex]
          const p1 = n.path[segIndex + 1]
          return p0 && p1 ? [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2, (p0[2] + p1[2]) / 2] : mid
        },
      },
      onActivate: (n) => {
        const p0 = n.path[segIndex]
        const p1 = n.path[segIndex + 1]
        const at: Point =
          p0 && p1 ? [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2, (p0[2] + p1[2]) / 2] : mid
        config.activateBranch(n, segIndex, at)
      },
    })
  }
  return handles
}

export function ductHandles(
  duct: DuctSegmentNodeType,
  sceneApi?: SceneApi,
): CanonicalHandleDescriptor<DuctSegmentNodeType>[] {
  const radius = ductRadiusM(duct)
  const elevation = ductElevationHandle(duct)
  const roll = ductRollHandle(duct)
  return [
    ...runPointHandles(duct, {
      minY: 0,
      standOff: Math.max(radius + 0.18, ELEVATION_STANDOFF),
    }),
    ...(elevation ? [elevation] : []),
    ...(roll ? [roll] : []),
    ...continuationAndBranchHandles(duct, sceneApi, {
      continuationGap: Math.max(0.28, radius + 0.18),
      continuationPlan: ductContinuationHandlePlan,
      activateContinuation: activateDuctContinuation,
      activateBranch: activateDuctBranch,
    }),
  ]
}

const pipeGradeRule: RunRule = {
  settle: preservePipeGrades,
  holds: pipeUpdatesPreserveGrades,
  reason: () => defaultI18n._(pipeGradeBlockedNotice),
}

export function pipeHandles(
  pipe: PipeSegmentNode,
  sceneApi?: SceneApi,
): CanonicalHandleDescriptor<PipeSegmentNode>[] {
  const radius = pipe.diameter / 2
  const elevation = pipeElevationHandle(pipe)
  return [
    ...runPointHandles(pipe, {
      standOff: Math.max(radius + 0.22, ELEVATION_STANDOFF),
      rule: pipeGradeRule,
    }),
    ...(elevation ? [elevation] : []),
    ...continuationAndBranchHandles(pipe, sceneApi, {
      continuationGap: Math.max(0.28, radius + 0.18),
      continuationPlan: pipeContinuationHandlePlan,
      activateContinuation: activatePipeContinuation,
      activateBranch: activatePipeBranch,
    }),
  ]
}
