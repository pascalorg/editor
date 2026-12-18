export function normalizeLegacyStructure(source: Record<string, unknown>): Record<string, unknown> {
  const nodes: Record<string, any> = { ...source }
  let changed = false
  for (const [id, node] of Object.entries(nodes)) {
    if (node?.type !== 'site' || !Array.isArray(node.children)) continue
    const children = node.children.map((child: any) => {
      if (!child || typeof child !== 'object' || typeof child.id !== 'string') return child
      if (!nodes[child.id]) nodes[child.id] = { ...child, parentId: id }
      changed = true
      return child.id
    })
    if (children.some((child: unknown, index: number) => child !== node.children[index])) {
      nodes[id] = { ...node, children }
    }
  }
  for (const [id, node] of Object.entries(nodes)) {
    // Linked floors were originally stored with a bare id. Reconciliation reads
    // the reference before the level is parsed, including on the viewer path.
    if (node?.type === 'level' && typeof node.instanceOf?.prototypeLevelId === 'string') {
      const { prototypeLevelId, ...link } = node.instanceOf
      nodes[id] = {
        ...node,
        instanceOf: { ...link, prototype: link.prototype ?? { target: prototypeLevelId } },
      }
      changed = true
      continue
    }
    // Door/window normalization parses defaults before structural migration.
    // Retain absence here so old openings cannot look like newly created ones.
    if (
      (node?.type === 'door' || node?.type === 'window') &&
      node.floorThresholdVersion === undefined
    ) {
      nodes[id] = { ...node, floorThresholdVersion: 0 }
      changed = true
      continue
    }
    if (node?.type === 'zone') {
      // Documentation-only zones have no ring. Keep their metadata without
      // inventing a room boundary for topology.
      const needsRing =
        node.polygon === undefined &&
        (node.spaceRole === undefined || node.spaceRole === 'generic') &&
        node.autoFromWalls !== true
      if (needsRing || typeof node.name !== 'string') {
        const fallback = node.spaceRole === 'room' ? 'Room' : 'Zone'
        nodes[id] = {
          ...node,
          name: typeof node.name === 'string' ? node.name : fallback,
          ...(needsRing ? { polygon: [] } : {}),
        }
        changed = true
      }
      continue
    }
    if (node?.type !== 'wall' || !Object.hasOwn(node, 'assemblyLayers')) continue
    const thickness = Array.isArray(node.assemblyLayers)
      ? node.assemblyLayers.reduce(
          (total: number, layer: any) =>
            typeof layer?.thickness === 'number' &&
            Number.isFinite(layer.thickness) &&
            layer.thickness > 0
              ? total + layer.thickness
              : total,
          0,
        )
      : 0
    const { assemblyLayers: _layers, ...wall } = node
    nodes[id] = thickness > 0 ? { ...wall, thickness } : wall
    changed = true
  }
  return changed ? nodes : source
}
