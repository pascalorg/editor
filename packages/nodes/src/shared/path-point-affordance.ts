import {
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  type FloorplanAffordance,
  type FloorplanAffordanceSession,
  linkPorts,
  linksOf,
  type PortConnectivity,
  resolveConnectivityUpdates,
  TUNING,
  useScene,
} from '@pascal-app/core'
import {
  isGridSnapActive,
  jointsCannotFollow,
  showRefusal,
  snapPointToGrid,
  type WallPlanPoint,
} from '@pascal-app/editor'
import { findNearestPortXZ, type ScenePort } from '@pascal-app/editor/distribution'
import { planRunEndCapFollowUpdates } from './automatic-run-end-cap'
import {
  detectFittingEndpoint,
  type FittingEndpoint,
  planFittingEndpointReaim,
} from './fitting-endpoint-reaim'
import { createFollowerFrames } from './follower-frames'
import { endpointLinkUpdates } from './linked-port'

/**
 * Shared "drag a path point" floor-plan affordance for polyline
 * distribution kinds (duct-segment / pipe-segment / lineset). It is the
 * 2D counterpart of their 3D `affordanceTools.selection` handles: one
 * draggable handle per path vertex, moved freely on the plan (XZ) using
 * the active snapping mode. The vertex's Y (elevation / slope) is held
 * fixed — plan editing never changes height.
 *
 * Like the 3D handles, dragging a vertex that sits on a fitting carries the
 * joint along (port connectivity): the fitting follows, connected runs stretch
 * along their own axis and translate across it, and that perpendicular slide
 * propagates down the chain. And — duct / pipe only — dragging the free end
 * of a straight run whose other end sits on an elbow re-aims that elbow to
 * follow the drag (bend angle adapts) instead of translating it rigidly. Holding
 * **Alt** detaches: the joint breaks for the drag so the vertex moves on its
 * own (no elbow re-aim, no connectivity follow). Behavioral parity with the
 * 3D selection tool.
 *
 * Wired via `def.floorplanAffordances['move-path-point']`; the floor-plan
 * builders emit `endpoint-handle` primitives carrying `{ pointIndex }` so
 * the dispatcher routes pointer-downs here.
 */
export type PathPointPayload = { pointIndex: number }

type PathShape = { path: ReadonlyArray<readonly [number, number, number]> }

export function createPathPointMoveAffordance<N extends PathShape & { id: AnyNodeId }>(
  kind: string,
): FloorplanAffordance<N> {
  const inert: FloorplanAffordanceSession = {
    affectedIds: [],
    apply() {},
    canCommit() {
      return false
    },
  }
  return {
    start({ node, payload, nodes }): FloorplanAffordanceSession {
      const { pointIndex } = payload as PathPointPayload
      const initialPath = node.path.map((p) => [...p] as [number, number, number])
      const target = initialPath[pointIndex]
      if (!target) return { ...inert, affectedIds: [node.id] }
      // Hold the dragged vertex's elevation — the plan move only shifts XZ.
      const y = target[1]

      // Connectivity snapshot: which fittings / runs are mated to this run's
      // endpoints so they follow the drag. Only endpoints (first / last vertex)
      // bear ports; interior vertices have no joint, so skip the analysis.
      const isEndpoint = pointIndex === 0 || pointIndex === initialPath.length - 1

      // Fitting re-aim (duct / pipe): if this is a straight run whose OTHER
      // end sits on an elbow collar (bend angle adapts) or a duct tee branch
      // collar (branch lean adapts), the fitting swings to follow the drag —
      // the 2D twin of the 3D selection handle's behaviour. Takes precedence
      // over the rigid connectivity follow for this endpoint.
      const fittingEndpoint: FittingEndpoint | null = isEndpoint
        ? detectFittingEndpoint(kind, initialPath, pointIndex, nodes, node.id)
        : null

      const connectivity: PortConnectivity | null = isEndpoint
        ? analyzePortConnectivity(node as unknown as AnyNode, nodes)
        : null

      const own = node as unknown as AnyNode
      const endpoint = pointIndex === 0 ? 'start' : 'end'
      const system = linkPorts(own)?.find((p) => p.id === endpoint)?.system
      // Snapshot possible collars once; pointer frames never enumerate the scene.
      const snapPorts: ScenePort[] = isEndpoint
        ? Object.values(nodes).flatMap((candidate) =>
            candidate.id === node.id || candidate.parentId !== own.parentId
              ? []
              : (linkPorts(candidate) ?? [])
                  .filter(
                    (p) =>
                      (!system || !p.system || p.system === system) &&
                      Math.abs(p.position[1] - y) < 1e-3,
                  )
                  .map((p) => ({ ...p, nodeId: candidate.id })),
          )
        : []
      const affectedIds: AnyNodeId[] = [
        ...new Set([
          node.id,
          ...(fittingEndpoint ? [fittingEndpoint.fitting.id as AnyNodeId] : []),
          ...(connectivity?.connections.map((c) => c.nodeId) ?? []),
          ...snapPorts.map((p) => p.nodeId),
          ...linksOf(own).flatMap((l) => (nodes[l.target] ? [nodes[l.target]!.id] : [])),
        ]),
      ]
      const frame = createFollowerFrames(nodes, node.id)
      let linkIds = new Set<AnyNodeId>()
      const write = (
        updates: { id: AnyNodeId; data: unknown }[],
        detached = false,
        snap?: ScenePort,
      ) => {
        const batch = new Map(
          frame(updates as { id: AnyNodeId; data: Partial<AnyNode> }[]).map((u) => [u.id, u]),
        )
        // Restore the previous frame's link fields before authoring this frame.
        for (const id of linkIds)
          batch.set(id, {
            id,
            data: { ...batch.get(id)?.data, links: [...linksOf(nodes[id])] } as Partial<AnyNode>,
          })
        const next = isEndpoint
          ? endpointLinkUpdates(nodes, [...batch.values()], node.id, endpoint, detached, snap)
          : [...batch.values()]
        linkIds = new Set(next.filter((u) => 'links' in u.data).map((u) => u.id))
        useScene.getState().updateNodes(next)
      }

      const endCapUpdates = (nextPath: [number, number, number][]) => {
        if ((kind !== 'duct-segment' && kind !== 'pipe-segment') || !isEndpoint) return []
        const preview = {
          ...(node as unknown as Record<string, unknown>),
          path: nextPath,
        } as AnyNode
        const endpoint = pointIndex === 0 ? 'start' : 'end'
        return planRunEndCapFollowUpdates(
          node as unknown as Parameters<typeof planRunEndCapFollowUpdates>[0],
          preview as Parameters<typeof planRunEndCapFollowUpdates>[1],
          endpoint,
          nodes,
        )
      }

      const followUpdates = (nextPath: [number, number, number][]) => {
        if (!connectivity) return []
        const preview = {
          ...(node as unknown as Record<string, unknown>),
          path: nextPath,
        } as AnyNode
        const updates = resolveConnectivityUpdates(connectivity, preview)?.filter(
          (u) => useScene.getState().nodes[u.id],
        )
        if (!updates) return null
        const capUpdates = endCapUpdates(nextPath)
        const capIds = new Set(capUpdates.map((update) => update.id))
        return [...updates.filter((update) => !capIds.has(update.id)), ...capUpdates]
      }

      let refused = false
      return {
        affectedIds,
        apply({ planPoint, modifiers }) {
          // Plan coords map x→world X, y→world Z.
          const raw: WallPlanPoint = [planPoint[0], planPoint[1]]
          const [sx, sz] = isGridSnapActive() ? snapPointToGrid(raw) : raw
          let dragged: [number, number, number] = [sx, y, sz]
          const snap = isEndpoint
            ? findNearestPortXZ(dragged, snapPorts, TUNING.run.connectionEnd)
            : null
          if (snap) dragged = [snap.position[0], y, snap.position[2]]
          // Alt = detach: break the joint for this drag — the elbow does NOT
          // re-aim and mated fittings / runs do NOT follow; the vertex moves
          // on its own. Mirrors the 3D selection drag and the wall corner.
          const detached = modifiers.altKey
          // Fitting re-aim: the fitting swings to follow the dragged end and
          // the run rides its re-aimed collar.
          const nextPath = initialPath.map((p, i) => (i === pointIndex ? dragged : p))
          const settle = (can: boolean) => {
            refused = !can
            showRefusal(refused ? jointsCannotFollow() : null, dragged)
          }
          const plan =
            !detached && fittingEndpoint
              ? planFittingEndpointReaim(fittingEndpoint, pointIndex, dragged)
              : null
          if (plan) {
            settle(true)
            write(
              [
                { id: node.id, data: { path: plan.path, wallAttachment: undefined } },
                plan.fittingUpdate,
                ...endCapUpdates(plan.path),
              ],
              false,
              snap ?? undefined,
            )
            return
          }
          const follow = detached ? [] : fittingEndpoint ? null : followUpdates(nextPath)
          // A turn out of range, or joints that cannot follow: shown alone, and not kept.
          settle(!!follow)
          write(
            [
              { id: node.id, data: { path: nextPath, wallAttachment: undefined } },
              ...(follow ?? []),
            ],
            detached,
            snap ?? undefined,
          )
        },
        canCommit() {
          const final = useScene.getState().nodes[node.id] as N | undefined
          return (
            !refused &&
            !!final &&
            (final as unknown as { type: string }).type === kind &&
            final.path.length >= 2
          )
        },
        cancel: () => showRefusal(null),
      }
    },
  }
}
