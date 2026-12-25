import {
  type AnyNode,
  linkPorts,
  nodeRegistry,
  type PlacementDefinition,
  queryNodes,
  TUNING,
} from '@pascal-app/core'

/** Indexed siblings supply member axes and ports to both placement and movement. */
export function snapSurfacePlacement(
  node: AnyNode,
  definition: PlacementDefinition,
  nodes: Readonly<Record<string, AnyNode>>,
  raw: readonly [number, number, number],
): AnyNode {
  if (definition.family !== 'place-on-surface' || !('position' in node)) return node
  const siblings = queryNodes(nodes, { parentId: node.parentId }).filter(
    (other) => other.id !== node.id && other.visible !== false,
  )
  let position: [number, number, number] = [...node.position]
  if (definition.options.snapTo?.includes('axis')) {
    let distance = TUNING.host.axis
    for (const sibling of siblings) {
      const shape = sibling as unknown as {
        start?: [number, number]
        end?: [number, number]
        position?: [number, number, number]
      }
      const snap = nodeRegistry.forNode(sibling)?.drawingSnap
      const start =
        snap === 'point' && shape.position ? [shape.position[0], shape.position[2]] : shape.start
      const end = snap === 'point' ? start : shape.end
      if (!snap || !start || !end || start.length !== 2 || end.length !== 2) continue
      const dx = end[0]! - start[0]!,
        dz = end[1]! - start[1]!
      const length = dx * dx + dz * dz
      const t = length
        ? Math.max(0, Math.min(1, ((raw[0] - start[0]!) * dx + (raw[2] - start[1]!) * dz) / length))
        : 0
      const x = start[0]! + dx * t,
        z = start[1]! + dz * t
      const d = Math.hypot(raw[0] - x, raw[2] - z)
      if (d < distance) {
        distance = d
        position = [x, position[1], z]
      }
    }
  }
  let result = { ...node, position } as AnyNode
  if (definition.options.snapTo?.includes('port')) {
    let distance = TUNING.host.connection
    for (const sibling of siblings)
      for (const target of linkPorts(sibling) ?? []) {
        let oriented = { ...node, position } as AnyNode
        if (
          'mount' in oriented &&
          'rotation' in oriented &&
          typeof oriented.rotation === 'number'
        ) {
          const [dx, dy, dz] = target.direction
          oriented = {
            ...oriented,
            mount: Math.abs(dy) > 0.9 ? (dy > 0 ? 'floor' : 'ceiling') : 'wall',
            rotation: Math.abs(dy) > 0.9 ? oriented.rotation : Math.atan2(dx, dz),
          } as AnyNode
        }
        for (const port of linkPorts(oriented) ?? []) {
          if (target.system !== port.system) continue
          let candidate = oriented
          const horizontal = Math.hypot(port.direction[0], port.direction[2])
          if (
            'rotation' in candidate &&
            horizontal > 0.1 &&
            Math.hypot(target.direction[0], target.direction[2]) > 0.1
          ) {
            const turn =
              Math.atan2(-target.direction[0], -target.direction[2]) -
              Math.atan2(port.direction[0], port.direction[2])
            const rotation = candidate.rotation
            candidate = {
              ...candidate,
              rotation:
                typeof rotation === 'number'
                  ? rotation + turn
                  : [rotation[0], rotation[1] + turn, rotation[2]],
            } as AnyNode
          }
          const mating = linkPorts(candidate)?.find((p) => p.id === port.id)
          if (
            !mating ||
            mating.direction.reduce((sum, n, i) => sum + n * target.direction[i]!, 0) > -0.95
          )
            continue
          const at = position.map(
            (value, i) => value + target.position[i]! - mating.position[i]!,
          ) as [number, number, number]
          const d = Math.hypot(...at.map((value, i) => value - raw[i]!))
          if (d < distance) {
            distance = d
            result = { ...candidate, position: at } as AnyNode
            // A mated port now owns placement; an earlier surface/axis must not pull it away.
            if ('surfaceBinding' in result) delete result.surfaceBinding
            if ('planBinding' in result) delete result.planBinding
          }
        }
      }
  }
  return result
}

/** The same occupancy rule runs on each move and turn, using declared footprints. */
export function surfacePlacementBlocked(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  if (!('position' in node)) return false
  const capability = nodeRegistry.forNode(node)?.capabilities.floorPlaced
  if (!capability || (capability.applies && !capability.applies(node))) return false
  const collides =
    typeof capability.collides === 'function' ? capability.collides(node) : capability.collides
  if (!collides) return false
  const bounds = (value: AnyNode) => {
    if (!('position' in value)) return null
    const capabilities = nodeRegistry.forNode(value)?.capabilities
    const footprint = capabilities?.floorPlaced?.footprint?.(value, { nodes })
    if (!footprint) return null
    const point = footprint.position ?? value.position
    const angle =
      footprint.rotation?.[1] ??
      ('rotation' in value
        ? Array.isArray(value.rotation)
          ? value.rotation[1]
          : value.rotation
        : 0)
    const c = Math.abs(Math.cos(angle)),
      s = Math.abs(Math.sin(angle))
    return {
      x: point[0],
      minY:
        value.position[1] +
        (capabilities?.dragBounds?.(value, nodes)?.center?.[1] ?? footprint.dimensions[1] / 2) -
        footprint.dimensions[1] / 2,
      height: footprint.dimensions[1],
      z: point[2],
      xHalf: (c * footprint.dimensions[0] + s * footprint.dimensions[2]) / 2,
      zHalf: (s * footprint.dimensions[0] + c * footprint.dimensions[2]) / 2,
    }
  }
  const box = bounds(node)
  if (!box) return false
  for (const other of queryNodes(nodes, { parentId: node.parentId })) {
    if (other.id === node.id || other.visible === false) continue
    const config = nodeRegistry.forNode(other)?.capabilities.floorPlaced
    if (!config || (config.applies && !config.applies(other))) continue
    if (!(typeof config.collides === 'function' ? config.collides(other) : config.collides))
      continue
    const target = bounds(other)
    if (
      target &&
      box.minY < target.minY + target.height - 1e-6 &&
      target.minY < box.minY + box.height - 1e-6 &&
      Math.abs(box.x - target.x) < box.xHalf + target.xHalf - 1e-6 &&
      Math.abs(box.z - target.z) < box.zHalf + target.zHalf - 1e-6
    )
      return true
  }
  return false
}
