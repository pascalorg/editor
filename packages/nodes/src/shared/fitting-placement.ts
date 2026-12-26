import {
  type AnyNode,
  type AnyNodeId,
  bestJoin,
  type DuctFittingNode,
  defaultI18n,
  type JoinPointer,
  linkPorts,
  PipeFittingNode,
  PipeSegmentNode,
  type PlacedDefinition,
  TUNING,
} from '@pascal-app/core'
import { isFreshPlacementMetadata, isUnplaced } from '@pascal-app/editor'
import {
  collectScenePorts,
  findNearestRunBody,
  type ScenePort,
} from '@pascal-app/editor/distribution'
import { Euler, Quaternion, Vector3 } from 'three'
import { localFittingPorts } from '../duct-fitting/ports'
import {
  isInlinePipeFitting,
  type PipeInlineInsertionPlan,
  planPipeInlineInsertion,
} from '../pipe-fitting/inline-insertion'
import { localPipeFittingPorts } from '../pipe-fitting/ports'
import {
  accessoryMateQuaternion,
  inheritFittingProfile,
  placeAccessPanel,
} from './accessory-placement'
import { autoOffsetInvalidationUpdates } from './auto-offset-tag'
import { createFittingSurfaceSupport } from './fitting-surface-support'
import { isPortKind } from './linked-port'
import { DUCT_PORT_SYSTEMS, DWV_PORT_SYSTEMS } from './port-systems'

type Vec3 = [number, number, number]
type FittingNode = DuctFittingNode | PipeFittingNode

export type ResolvedFittingPlacement<N extends FittingNode> = {
  position: Vec3
  rotation: Vec3
  snapPort: ScenePort | null
  /** On the face of a run. */
  mounted?: boolean
  insertion: PipeInlineInsertionPlan | null
  node: N
  valid: boolean
  blocked?: string | null
}

/**
 * Pure placement resolver shared by duct and pipe fittings — used both by the
 * `place-on-surface` family's `placeOnHost` hook and directly by surface-support tests.
 */
export function resolveFittingPlacement<N extends FittingNode>(args: {
  raw: Vec3
  node: N
  gridStep: number
  manualQuat?: Quaternion
  surfaceHit: boolean
  surfaceNormal?: Vec3
  levelId: AnyNodeId | null
  nodes: Readonly<Record<string, AnyNode>>
  free?: boolean
  support?: ReturnType<typeof createFittingSurfaceSupport>
  /** What points at it, and at what. */
  pointer?: JoinPointer
  over?: string
}): ResolvedFittingPlacement<N> {
  const {
    raw,
    node,
    gridStep,
    manualQuat = new Quaternion(),
    surfaceHit,
    surfaceNormal,
    levelId,
    nodes,
    free = false,
    support = createFittingSurfaceSupport(),
    pointer,
    over,
  } = args
  const isDuct = node.type === 'duct-fitting'
  const recordNodes = nodes as Record<AnyNodeId, AnyNode>

  // Duct access panel sits flat on a duct face when snapping is enabled.
  if (isDuct && (node as DuctFittingNode).fittingType === 'access-panel') {
    const ductNode = node as DuctFittingNode
    const mounted =
      !free && levelId
        ? placeAccessPanel(raw, ductNode, recordNodes, levelId, surfaceHit, gridStep, {
            pointer,
            over,
          })
        : null
    if (mounted) {
      return {
        position: mounted.position,
        rotation: mounted.rotation,
        snapPort: null,
        mounted: true,
        insertion: null,
        node,
        valid: true,
      }
    }
    const normal = new Vector3(...(surfaceNormal ?? [0, 1, 0])).normalize()
    const orientation = manualQuat
      .clone()
      .multiply(new Quaternion().setFromUnitVectors(new Vector3(0, 0, 1), normal))
    const euler = new Euler().setFromQuaternion(orientation)
    const rotation: Vec3 = [euler.x, euler.y, euler.z]
    const snapped = snapPoint(raw, gridStep, surfaceNormal)
    return {
      position: support(ductNode, rotation, snapped, raw, surfaceNormal),
      rotation,
      snapPort: null,
      insertion: null,
      node,
      valid: true,
    }
  }

  // Port mating: snap inlet collar onto any compatible open port and align in 3D.
  const systems = isDuct ? DUCT_PORT_SYSTEMS : DWV_PORT_SYSTEMS
  const aim = { nodes, pointer, over }
  const ports =
    !free && levelId
      ? collectScenePorts({ systems, levelId, excludeNodeId: node.id }, recordNodes)
      : []
  const port = bestJoin(
    ports.map((port) => {
      const [x, y, z] = port.position
      const gap = Math.hypot(x - raw[0], surfaceHit ? y - raw[1] : 0, z - raw[2])
      return {
        a: { part: { ...node, parentId: levelId }, end: { position: raw, system: systems } },
        b: { part: nodes[port.nodeId], end: port },
        seen: { gap, depth: surfaceHit ? 0 : -y },
        port,
      }
    }),
    { ...aim, within: TUNING.run.connectionEnd },
  )?.port
  if (port) {
    const fittedNode = inheritFittingProfile(node, port, recordNodes)
    const mate = isDuct
      ? accessoryMateQuaternion(fittedNode as DuctFittingNode, port, recordNodes)
      : new Quaternion().setFromUnitVectors(
          new Vector3(1, 0, 0),
          new Vector3(...port.direction).normalize(),
        )
    const final = manualQuat.clone().multiply(mate)
    const inlet = isDuct
      ? localFittingPorts(fittedNode as DuctFittingNode)[0]!
      : localPipeFittingPorts(fittedNode as PipeFittingNode)[0]!
    const inletWorldOffset = inlet.position.clone().applyQuaternion(final)
    const position = new Vector3(...port.position).sub(inletWorldOffset)
    const euler = new Euler().setFromQuaternion(final)
    return {
      position: [position.x, position.y, position.z],
      rotation: [euler.x, euler.y, euler.z],
      snapPort: port,
      insertion: null,
      node: fittedNode,
      valid: true,
    }
  }

  // Inline pipe fitting insertion: split an existing pipe segment cleanly.
  if (!isDuct && !free && levelId && isInlinePipeFitting(node as PipeFittingNode)) {
    const pipeNode = node as PipeFittingNode
    const filter = { kinds: ['pipe-segment'], levelId, pointer, over }
    const hit = findNearestRunBody(raw, 0.5, filter, recordNodes, !surfaceHit)
    const run = hit ? nodes[hit.nodeId] : null
    if (hit && isPortKind(run, 'pipe-segment')) {
      const insertion = planPipeInlineInsertion(run, hit, pipeNode)
      const axis = new Vector3(...run.path[hit.segmentIndex + 1]!)
        .sub(new Vector3(...run.path[hit.segmentIndex]!))
        .normalize()
      const target: ScenePort = {
        id: 'body',
        nodeId: run.id,
        position: hit.point,
        direction: [axis.x, axis.y, axis.z],
        diameter: run.diameter,
        system: run.system,
      }
      if (insertion) {
        return {
          position: insertion.fitting.position,
          rotation: insertion.fitting.rotation,
          snapPort: target,
          insertion,
          node: insertion.fitting as N,
          valid: true,
        }
      }
      const orientation = new Euler().setFromQuaternion(
        new Quaternion().setFromUnitVectors(new Vector3(1, 0, 0), axis),
      )
      return {
        position: hit.point,
        rotation: [orientation.x, orientation.y, orientation.z],
        snapPort: target,
        insertion: null,
        node: PipeFittingNode.parse({
          ...pipeNode,
          diameter: run.diameter,
          pipeMaterial: run.pipeMaterial,
          system: run.system,
        }) as N,
        valid: false,
        blocked: defaultI18n._(
          /* i18n */ {
            id: 'node.fitting.placement.runTooShort',
            message: 'Not enough straight pipe for this fitting.',
          },
        ),
      }
    }
  }

  const euler = new Euler().setFromQuaternion(manualQuat)
  const rotation: Vec3 = [euler.x, euler.y, euler.z]
  const snapped = snapPoint(raw, gridStep, surfaceNormal)
  return {
    position: support(node, rotation, snapped, raw, surfaceNormal),
    rotation,
    snapPort: null,
    insertion: null,
    node,
    valid: true,
  }
}

function snapPoint(raw: Vec3, gridStep: number, surfaceNormal?: Vec3): Vec3 {
  if (gridStep <= 0) return [...raw]
  const q = (v: number) => Math.round(v / gridStep) * gridStep
  if (surfaceNormal && Math.abs(surfaceNormal[1]) < 0.5) return [q(raw[0]), q(raw[1]), q(raw[2])]
  return [q(raw[0]), raw[1], q(raw[2])]
}

function fittingDisplayName(fittingType: string): string {
  return fittingType.replaceAll('-', ' ').replace(/^./, (c) => c.toUpperCase())
}

const distance = (a: readonly number[], b: readonly number[]) =>
  Math.hypot(...a.map((v, i) => v - b[i]!))

function hasCoincidentOpenPort(node: AnyNode, ports: readonly ScenePort[]): boolean {
  const ownPorts = linkPorts(node) ?? []
  for (const own of ownPorts) {
    for (const target of ports) {
      if (distance(own.position, target.position) <= 0.02) return true
    }
  }
  return false
}

/** A duct or pipe fitting: taken in by an open end or a run, else resting on what it is put on. */
function fittingPlacement<N extends FittingNode>(
  own: Pick<PlacedDefinition<N>, 'arrive'> & {
    invalidationUpdates?: (
      nodes: Readonly<Record<string, AnyNode>>,
      id: AnyNodeId,
    ) => { id: AnyNodeId; data: Partial<AnyNode> }[]
  },
): PlacedDefinition<N> {
  const support = createFittingSurfaceSupport()

  return {
    goesOn: [
      { facing: 'up', takes: 'load', carries: false },
      { facing: 'side', takes: 'fixing' },
      { facing: 'down', takes: 'fixing' },
      { facing: 'slope', takes: 'fixing' },
    ],
    pose: 'vertical',
    parent: 'level',
    snapTo: ['run'],
    fit(node, { surface, at, point, height, nodes, free, gridStep, pointer, over }) {
      // One that stands already moves as it is, at its own height.
      if (!isUnplaced(node.id))
        return { node, changes: own.invalidationUpdates?.(nodes, node.id as AnyNodeId) }
      const [x, y, z] = surface?.frame(at?.u ?? 0, at?.v ?? 0).axes[1] ?? [0, 1, 0]
      const resolved = resolveFittingPlacement({
        raw: surface ? node.position : point,
        node,
        gridStep,
        manualQuat: new Quaternion().setFromEuler(new Euler(...node.rotation)),
        surfaceHit: !!surface || Math.abs(point[1]) > 1e-4,
        surfaceNormal: [x, y, z],
        levelId: (node.parentId ?? null) as AnyNodeId | null,
        nodes,
        free: free && gridStep <= 0,
        support,
        pointer,
        over,
      })
      // A copy in hand meets a run as a new one does; anywhere else it stays as it was.
      if (isFreshPlacementMetadata(node.metadata) && !resolved.snapPort && !resolved.mounted)
        return {
          node: {
            ...node,
            position: [node.position[0], height ?? node.position[1], node.position[2]],
          },
        }
      // It rests by its own shape and holds on to no surface.
      const {
        surfaceBinding: _,
        surfaceRotation: __,
        ...landed
      } = resolved.node as N & {
        surfaceBinding?: unknown
        surfaceRotation?: unknown
      }
      return {
        node: {
          ...landed,
          name: node.name ?? fittingDisplayName(resolved.node.fittingType),
          position: resolved.position,
          rotation: resolved.rotation,
        } as unknown as N,
        ...(resolved.blocked && { refused: { reason: resolved.blocked } }),
      }
    },
    ...(own.arrive && { arrive: own.arrive }),
  }
}

/** The run a fitting stands in is divided there: the run ends at the fitting, a new one goes on. */
const arriveInline: NonNullable<PlacedDefinition<PipeFittingNode>['arrive']> = (
  pipeFitting,
  { nodes },
) => {
  const levelId = (pipeFitting.parentId ?? null) as AnyNodeId | null
  if (!levelId || !isInlinePipeFitting(pipeFitting)) return { node: pipeFitting }
  const recordNodes = nodes as Record<AnyNodeId, AnyNode>
  // If already mated to an open port, place normally without splitting a run.
  const openPorts = collectScenePorts(
    { systems: DWV_PORT_SYSTEMS, levelId, excludeNodeId: pipeFitting.id },
    recordNodes,
  )
  if (hasCoincidentOpenPort(pipeFitting, openPorts)) return { node: pipeFitting }
  const hit = findNearestRunBody(
    pipeFitting.position,
    0.5,
    { kinds: ['pipe-segment'], levelId },
    recordNodes,
  )
  const run = hit ? nodes[hit.nodeId] : null
  if (!(hit && isPortKind(run, 'pipe-segment'))) return { node: pipeFitting }
  const insertion = planPipeInlineInsertion(run, hit, pipeFitting)
  // Put down free beside a run, it is not part of it.
  if (!insertion || distance(insertion.fitting.position, pipeFitting.position) > 1e-3)
    return { node: pipeFitting }
  const parentId = (insertion.runTail.parentId as AnyNodeId | null) ?? levelId
  const runTail = PipeSegmentNode.parse({ ...insertion.runTail, id: undefined })
  return {
    node: {
      ...pipeFitting,
      ...insertion.fitting,
      id: pipeFitting.id,
      name: pipeFitting.name,
      parentId,
    },
    changes: [insertion.runUpdate],
    creates: [{ node: runTail, parentId }],
  }
}

export const ductFittingPlacement = fittingPlacement<DuctFittingNode>({
  invalidationUpdates: autoOffsetInvalidationUpdates,
})

export const pipeFittingPlacement = fittingPlacement<PipeFittingNode>({ arrive: arriveInline })
