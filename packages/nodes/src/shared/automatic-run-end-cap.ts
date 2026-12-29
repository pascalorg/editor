import {
  type AnyNode,
  type AnyNodeId,
  DuctFittingNode,
  type DuctSegmentNode,
  linkedPortLinks,
  linkPorts,
  PipeFittingNode,
  type PipeSegmentNode,
  PORTS_MEET_M,
  portDistributionRole,
  portsCoincide,
} from '@pascal-app/core'
import { queryNodes } from '@pascal-app/core/runtime'
import type { ScenePort } from '@pascal-app/editor/distribution'
import { Euler, Quaternion, Vector3 } from 'three'
import { localFittingPorts } from '../duct-fitting/ports'
import { ductPortDiameterM } from '../duct-segment/profile'
import { localPipeFittingPorts } from '../pipe-fitting/ports'
import { accessoryMateQuaternion } from './accessory-placement'
import { isPortKind } from './linked-port'

const END_CAP_OWNER_ID_KEY = 'automaticRunEndCapOwnerId'
const END_CAP_ENDPOINT_KEY = 'automaticRunEndCapEndpoint'

function runEndpoint(
  path: Array<readonly [number, number, number]>,
  endpoint: 'start' | 'end',
): { position: [number, number, number]; direction: [number, number, number] } | null {
  if (path.length < 2) return null
  const index = endpoint === 'start' ? 0 : path.length - 1
  const neighborIndex = endpoint === 'start' ? 1 : path.length - 2
  const position = [...path[index]!] as [number, number, number]
  const neighbor = path[neighborIndex]!
  const delta: [number, number, number] = [
    position[0] - neighbor[0],
    position[1] - neighbor[1],
    position[2] - neighbor[2],
  ]
  const length = Math.hypot(...delta)
  return {
    position,
    direction:
      length < 1e-9 ? [1, 0, 0] : [delta[0] / length, delta[1] / length, delta[2] / length],
  }
}

function placeInletAtPort(
  port: ScenePort,
  inletPosition: Vector3,
  rotation: Quaternion,
): { position: [number, number, number]; rotation: [number, number, number] } {
  const offset = inletPosition.clone().applyQuaternion(rotation)
  const position = new Vector3(...port.position).sub(offset)
  const euler = new Euler().setFromQuaternion(rotation)
  return {
    position: [position.x, position.y, position.z],
    rotation: [euler.x, euler.y, euler.z],
  }
}

export function createDuctRunEndCap(
  duct: DuctSegmentNode,
  endpoint: 'start' | 'end' = 'end',
  id?: string,
): DuctFittingNode | null {
  const end = runEndpoint(duct.path, endpoint)
  if (!end) return null
  const port: ScenePort = {
    ...end,
    id: endpoint,
    nodeId: duct.id,
    diameter: ductPortDiameterM(duct),
    shape: duct.shape,
    width: duct.width,
    height: duct.height,
    system: duct.system,
  }
  const cap = DuctFittingNode.parse({
    id,
    name: 'End Cap',
    metadata: {
      [END_CAP_OWNER_ID_KEY]: duct.id,
      [END_CAP_ENDPOINT_KEY]: endpoint,
    },
    fittingType: 'end-cap',
    shape: duct.shape,
    shape2: duct.shape,
    width: duct.width,
    height: duct.height,
    width2: duct.width,
    height2: duct.height,
    diameter: port.diameter,
    diameter2: port.diameter,
    ductMaterial: duct.ductMaterial === 'spiral' ? 'sheet-metal' : duct.ductMaterial,
    system: duct.system,
  })
  const rotation = accessoryMateQuaternion(cap, port, {
    [duct.id]: duct,
  } as Record<AnyNodeId, AnyNode>)
  const inlet = localFittingPorts(cap)[0]
  if (!inlet) return null
  return DuctFittingNode.parse({
    ...cap,
    ...placeInletAtPort(port, inlet.position, rotation),
  })
}

export function createPipeRunEndCap(
  pipe: PipeSegmentNode,
  endpoint: 'start' | 'end' = 'end',
  id?: string,
): PipeFittingNode | null {
  const end = runEndpoint(pipe.path, endpoint)
  if (!end) return null
  const port: ScenePort = {
    ...end,
    id: endpoint,
    nodeId: pipe.id,
    diameter: pipe.diameter,
    system: pipe.system,
  }
  const cap = PipeFittingNode.parse({
    id,
    name: 'End Cap',
    metadata: {
      [END_CAP_OWNER_ID_KEY]: pipe.id,
      [END_CAP_ENDPOINT_KEY]: endpoint,
    },
    fittingType: 'end-cap',
    diameter: pipe.diameter,
    diameter2: pipe.diameter,
    pipeMaterial: pipe.pipeMaterial,
    system: pipe.system,
  })
  const rotation = new Quaternion().setFromUnitVectors(
    new Vector3(1, 0, 0),
    new Vector3(...port.direction).normalize(),
  )
  const inlet = localPipeFittingPorts(cap)[0]
  if (!inlet) return null
  return PipeFittingNode.parse({
    ...cap,
    ...placeInletAtPort(port, inlet.position, rotation),
  })
}

export function isRunEndCapPort(
  port: ScenePort,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  const owner = nodes[port.nodeId]
  return (
    (isPortKind(owner, 'duct-fitting') || isPortKind(owner, 'pipe-fitting')) &&
    owner.fittingType === 'end-cap'
  )
}

type Cap = DuctFittingNode | PipeFittingNode
type Nodes = Readonly<Record<string, AnyNode>>

// Old splits rewired the joint but left the original run in the metadata.
// Without a joint, require both the recorded owner and a coincident collar.
function automaticOwner(cap: Cap, nodes: Nodes) {
  const id = cap.metadata[END_CAP_OWNER_ID_KEY]
  const endpoint = cap.metadata[END_CAP_ENDPOINT_KEY]
  if (typeof id !== 'string' || (endpoint !== 'start' && endpoint !== 'end')) return
  const links = linkedPortLinks(cap, (key) => nodes[key])
  if (links.length) {
    const [link] = links
    const target = link && nodes[link.target]
    return links.length === 1 && target && portDistributionRole(target) === 'run' ? link : undefined
  }
  const run = nodes[id]
  if (!run || run.parentId !== cap.parentId) return
  const port = linkPorts(run)?.find((p) => p.id === endpoint)
  const inlet = linkPorts(cap)?.[0]
  if (port && inlet && portsCoincide(port, inlet, PORTS_MEET_M))
    return { target: id, targetPort: endpoint }
}

type Transfer = { from: string; to: string; endpoint: string; nextEndpoint: string }

export function runEndCapEdits(
  nodes: Nodes,
  ports: ScenePort[],
  transfers: Transfer[],
  type: Cap['type'] | Cap['type'][] = ['pipe-fitting', 'duct-fitting'],
) {
  const changes: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
  const removals: AnyNodeId[] = []
  if (!ports.length && !transfers.length) return { changes, removals }
  for (const cap of queryNodes<Cap>(nodes, { type })) {
    if (cap.fittingType !== 'end-cap') continue
    const owner = automaticOwner(cap, nodes)
    if (
      ports.some(
        (p) => p.nodeId === cap.id || (p.nodeId === owner?.target && p.id === owner.targetPort),
      )
    ) {
      removals.push(cap.id)
      continue
    }
    if (!owner) continue
    const transfer = transfers.find(
      (t) => t.from === owner.target && t.endpoint === owner.targetPort,
    )
    const recorded = cap.metadata[END_CAP_OWNER_ID_KEY]
    const repair = recorded !== owner.target && transfers.some((t) => t.from === recorded)
    if (!transfer && !repair) continue
    changes.push({
      id: cap.id,
      data: {
        metadata: {
          ...cap.metadata,
          [END_CAP_OWNER_ID_KEY]: transfer?.to ?? owner.target,
          [END_CAP_ENDPOINT_KEY]: transfer?.nextEndpoint ?? owner.targetPort,
        },
      },
    })
  }
  return { changes, removals }
}

export function findMatedRunEndCapIds(
  source: ScenePort | null,
  nodes: Nodes,
  fittingKind: Cap['type'],
): AnyNodeId[] {
  return source ? runEndCapEdits(nodes, [source], [], fittingKind).removals : []
}

export function findAutomaticRunEndCapIds(
  runId: AnyNodeId,
  nodes: Nodes,
  fittingKind: Cap['type'],
): AnyNodeId[] {
  return queryNodes<Cap>(nodes, { type: fittingKind }).flatMap((cap) =>
    cap.fittingType === 'end-cap' && automaticOwner(cap, nodes)?.target === runId ? [cap.id] : [],
  )
}

export function planRunEndCapFollowUpdates(
  originalRun: DuctSegmentNode | PipeSegmentNode,
  nextRun: DuctSegmentNode | PipeSegmentNode,
  endpoint: 'start' | 'end',
  nodes: Readonly<Record<string, AnyNode>>,
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  if (originalRun.type !== nextRun.type) return []
  const capIds = linkedPortLinks(nodes[originalRun.id] ?? originalRun, (id) => nodes[id]).flatMap(
    (link) => {
      const cap = nodes[link.target]
      return link.port === endpoint &&
        (isPortKind(cap, 'duct-fitting') || isPortKind(cap, 'pipe-fitting')) &&
        cap.fittingType === 'end-cap'
        ? [cap.id]
        : []
    },
  )
  if (capIds.length === 0) return []
  const placed = isPortKind(nextRun, 'duct-segment')
    ? createDuctRunEndCap(nextRun, endpoint)
    : createPipeRunEndCap(nextRun, endpoint)
  if (!placed) return []
  return capIds.map((id) => ({
    id,
    data: { position: placed.position, rotation: placed.rotation } as Partial<AnyNode>,
  }))
}

/** A split transfers the far cap to the new tail without moving its collar. */
export function transferRunEndCapOwnership(
  nodes: Readonly<Record<string, AnyNode>>,
  previousId: AnyNodeId,
  nextId: AnyNodeId,
  endpoint: 'start' | 'end',
  nextEndpoint: 'start' | 'end' = endpoint,
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  return runEndCapEdits(nodes, [], [{ from: previousId, to: nextId, endpoint, nextEndpoint }])
    .changes
}
