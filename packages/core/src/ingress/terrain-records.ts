import type { StoredScene } from './normalize-scene'

type Stored = Record<string, unknown>
const record = (node: unknown): Stored =>
  node && typeof node === 'object' && !Array.isArray(node) ? (node as Stored) : {}

const isTiled = (node: Stored) => node.type === 'terrain-tile' || node.type === 'terrain-break'

/** An imported ramp element was stored under its class name, which is now the drawn ramp's kind. */
const isRampElement = (node: Stored) =>
  node.type === 'ramp' && !('segments' in node) && ('containedIn' in node || 'shapeSource' in node)

/** A ramp drawn before its endpoints and its graded site were stored as references. */
const hasBareTargets = (node: Stored) =>
  node.type === 'ramp' &&
  ('startTargetId' in node || 'endTargetId' in node || 'siteId' in record(node.terrainEffect))

function withTargets({ startTargetId, endTargetId, ...node }: Stored): Stored {
  const { siteId, ...effect } = record(node.terrainEffect)
  return {
    ...node,
    ...(startTargetId ? { startTarget: { target: startTargetId } } : {}),
    ...(endTargetId ? { endTarget: { target: endTargetId } } : {}),
    ...(siteId ? { terrainEffect: { site: { target: siteId }, ...effect } } : {}),
  }
}

/**
 * Brings the records Terrain v2 reads differently up to it, in a scene saved at any version.
 *
 * A site with tiles or breaks under it is named as version 2, whatever it was saved with. One
 * without them keeps what it says, and an empty version is dropped: version 1 is what an absent
 * field means, so it is never written.
 */
export function withTerrainRecords<T extends StoredScene>(scene: T): T {
  const tiledSites = new Set<unknown>()
  const sites: [string, Stored][] = []
  const changed: StoredScene['nodes'] = {}
  for (const id in scene.nodes) {
    const node = record(scene.nodes[id])
    if (isTiled(node)) tiledSites.add(node.parentId)
    else if (node.type === 'site') sites.push([id, node])
    else if (isRampElement(node)) changed[id] = { ...node, type: 'element', bimClass: 'ramp' }
    else if (hasBareTargets(node)) changed[id] = withTargets(node)
  }
  for (const [id, node] of sites) {
    if (tiledSites.has(id)) {
      if (node.terrainVersion !== 2) changed[id] = { ...node, terrainVersion: 2 }
    } else if (node.terrainVersion === null) {
      const { terrainVersion: _empty, ...rest } = node
      changed[id] = rest
    }
  }
  return Object.keys(changed).length ? { ...scene, nodes: { ...scene.nodes, ...changed } } : scene
}
