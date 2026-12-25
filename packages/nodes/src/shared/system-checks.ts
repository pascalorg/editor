import {
  type AnyNode,
  type AnyNodeId,
  buildPortComponents,
  collectSystemPorts,
  distributionPointToWorld,
  getWallBaseElevationForNodes,
  getWallCurveFrameAt,
  getWallEffectiveHeightForNodes,
  getWallFaceOffsets,
  isNativeWall,
  linkedPortLinks,
  nodeRegistry,
  validateDwv,
} from '@pascal-app/core'
import { connectionCompatibility } from '@pascal-app/editor/distribution'
import { Box3, Ray, Vector3 } from 'three'
import { isPortKind } from './linked-port'
import { planRunHangerSlots } from './run-hangers'

export type SystemFinding = {
  code: string
  message: string
  nodeIds: AnyNodeId[]
  severity: 'error' | 'warning'
}

export function checkDistributionSystems(nodes: Record<AnyNodeId, AnyNode>): SystemFinding[] {
  const findings: SystemFinding[] = [...validateDwv(nodes)]
  const ports = collectSystemPorts(nodes)
  const joined = new Set<number>()
  const connectedPairs = new Set<string>()
  for (let i = 0; i < ports.length; i++) {
    const a = ports[i]!
    const owner = nodes[a.nodeId]
    if (owner) {
      for (const link of linkedPortLinks(owner, (id) => nodes[id as AnyNodeId])) {
        if (link.port !== a.port.id) continue
        joined.add(i)
        connectedPairs.add([a.nodeId, link.target].sort().join('|'))
      }
    }
    // A clash between incompatible collars is also worth reporting when both are free.
    for (let j = i + 1; j < ports.length; j++) {
      const b = ports[j]!
      if (a.nodeId === b.nodeId || Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) > 0.05) continue
      const profile = (entry: typeof a) => {
        const node = nodes[entry.nodeId]
        return isPortKind(node, 'duct-segment')
          ? { ...entry.port, shape: node.shape, width: node.width, height: node.height }
          : entry.port
      }
      const compatibility = connectionCompatibility(profile(a), profile(b))
      if (compatibility.status !== 'match')
        findings.push({
          code: 'connection-mismatch',
          message: compatibility.label,
          nodeIds: [a.nodeId, b.nodeId],
          severity: compatibility.status === 'incompatible' ? 'error' : 'warning',
        })
    }
  }
  ports.forEach((entry, index) => {
    if (!joined.has(index))
      findings.push({
        code: 'open-end',
        message: `Open connection: ${entry.port.id}`,
        nodeIds: [entry.nodeId],
        severity: 'warning',
      })
  })
  const components = buildPortComponents(nodes)
  for (const component of components) {
    const hasEquipment = component.some(
      (id) => nodeRegistry.forNode(nodes[id]!)?.distributionRole === 'equipment',
    )
    const systems = new Set(
      ports.filter((port) => component.includes(port.nodeId)).map((port) => port.system),
    )
    const hasSeparatePeer = components.some(
      (other) =>
        other !== component &&
        ports.some((port) => other.includes(port.nodeId) && systems.has(port.system)),
    )
    if (!hasEquipment && hasSeparatePeer)
      findings.push({
        code: 'disconnected-branch',
        message:
          'Separate branch: no connection to the other branches of this system. Review whether this is intentional.',
        nodeIds: component,
        severity: 'warning',
      })
  }
  const runs = Object.values(nodes).filter(
    (node) => isPortKind(node, 'duct-segment') || isPortKind(node, 'pipe-segment'),
  )
  const world = (node: AnyNode, point: readonly [number, number, number]) =>
    new Vector3(...distributionPointToWorld(node, point, nodes))
  const segments = runs.flatMap((run) => {
    const radius =
      (isPortKind(run, 'duct-segment') && run.shape !== 'round'
        ? Math.hypot(run.width, run.height)
        : run.diameter) / 2
    return run.path.slice(1).map((point, index) => ({
      run,
      a: world(run, run.path[index]!),
      b: world(run, point),
      radius,
    }))
  })
  const clashes = new Set<string>()
  const addClash = (a: AnyNodeId, b: AnyNodeId, message: string) => {
    const key = [a, b].sort().join('|')
    if (clashes.has(key)) return
    clashes.add(key)
    findings.push({ code: 'possible-intersection', message, nodeIds: [a, b], severity: 'warning' })
  }
  for (let i = 0; i < segments.length; i++) {
    const a = segments[i]!
    for (let j = i + 1; j < segments.length; j++) {
      const b = segments[j]!
      if (a.run.id === b.run.id || connectedPairs.has([a.run.id, b.run.id].sort().join('|')))
        continue
      const box = new Box3().setFromPoints([b.a, b.b]).expandByScalar(a.radius + b.radius)
      if (segmentHitsBox(a.a, a.b, box))
        addClash(a.run.id, b.run.id, 'Possible run intersection. Inspect the highlighted runs.')
    }
  }
  for (const wall of Object.values(nodes)) {
    if (!isNativeWall(wall)) continue
    const base = getWallBaseElevationForNodes(wall, nodes)
    const top =
      base +
      Math.max(
        getWallEffectiveHeightForNodes(wall, nodes, 0),
        getWallEffectiveHeightForNodes(wall, nodes, 1),
      )
    const points: Vector3[] = []
    for (let i = 0; i <= 16; i++) {
      const frame = getWallCurveFrameAt(wall, i / 16)
      points.push(
        world(wall, [frame.point.x, base, frame.point.y]),
        world(wall, [frame.point.x, top, frame.point.y]),
      )
    }
    const box = new Box3()
      .setFromPoints(points)
      .expandByScalar(Math.max(getWallFaceOffsets(wall).a, -getWallFaceOffsets(wall).b))
    for (const segment of segments) {
      if (segment.run.wallAttachment?.wallId === wall.id) continue
      if (segmentHitsBox(segment.a, segment.b, box.clone().expandByScalar(segment.radius)))
        addClash(
          segment.run.id,
          wall.id,
          'Possible wall intersection. Check the wall opening and run clearance.',
        )
    }
  }
  for (const run of runs) {
    const missing = planRunHangerSlots(run, nodes).filter((slot) => !(slot.skipped || slot.hanger))
    if (missing.length)
      findings.push({
        code: 'unsupported-hanger',
        message: `${missing.length} hanger${missing.length === 1 ? '' : 's'} without a support.`,
        nodeIds: [run.id],
        severity: 'warning',
      })
  }
  return findings.sort((a, b) => Number(a.severity !== 'error') - Number(b.severity !== 'error'))
}

function segmentHitsBox(start: Vector3, end: Vector3, box: Box3): boolean {
  if (box.containsPoint(start)) return true
  const delta = end.clone().sub(start)
  const length = delta.length()
  if (length < 1e-9) return false
  const hit = new Ray(start, delta.divideScalar(length)).intersectBox(box, new Vector3())
  return !!hit && hit.distanceTo(start) <= length
}
