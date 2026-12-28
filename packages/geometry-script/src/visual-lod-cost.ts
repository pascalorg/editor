import type { TierCost } from '@pascal-app/core/schema'

type Primitive = {
  mode?: number
  targets?: unknown[]
  indices?: number
  attributes: { POSITION: number }
}
export type GlbStats = {
  scene?: number
  scenes?: { nodes?: number[] }[]
  animations?: unknown[]
  skins?: unknown[]
  images?: { uri?: string }[]
  buffers?: { uri?: string }[]
  nodes: {
    children?: number[]
    skin?: number
    mesh?: number
    extensions?: { EXT_mesh_gpu_instancing?: { attributes: Record<string, number | null> } }
  }[]
  meshes: { primitives: Primitive[] }[]
  accessors: { count: number; bufferView?: number; type: string; componentType: number }[]
  bufferViews: { byteLength: number }[]
}
export function readGlb(bytes: ArrayBuffer): GlbStats {
  const view = new DataView(bytes)
  if (
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== bytes.byteLength ||
    view.getUint32(16, true) !== 0x4e4f534a
  )
    throw new Error('Expected binary glTF 2.0')
  return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, view.getUint32(12, true))))
}

/** Points and lines are drawn, but have no triangles. */
function primitiveTriangles({ mode = 4, indices, attributes }: Primitive, doc: GlbStats) {
  const count = doc.accessors[indices ?? attributes.POSITION]?.count ?? 0
  if (mode === 4) return Math.floor(count / 3)
  return mode > 4 ? Math.max(0, count - 2) : 0
}

/**
 * The copies a node draws: a loader takes the count of the transforms. In a GLB from elsewhere the
 * colors can keep the capacity of an InstancedMesh, and one that draws none has no transforms.
 */
function drawnCopies(node: GlbStats['nodes'][number], doc: GlbStats) {
  const instancing = node.extensions?.EXT_mesh_gpu_instancing
  if (!instancing) return 1
  const { TRANSLATION, ROTATION, SCALE, ...others } = instancing.attributes
  const id = TRANSLATION ?? ROTATION ?? SCALE ?? Object.values(others)[0]
  return id === undefined || id === null ? 0 : (doc.accessors[id]?.count ?? 0)
}

export function costOf(bytes: ArrayBuffer, doc = readGlb(bytes)): TierCost {
  const counts = (doc.meshes ?? []).map((m) =>
    m.primitives.reduce((sum, p) => sum + primitiveTriangles(p, doc), 0),
  )
  let drawnTriangles = 0,
    drawGroups = 0
  const pending = [...(doc.scenes?.[doc.scene ?? 0]?.nodes ?? [])]
  const seen = new Set<number>()
  while (pending.length) {
    const id = pending.pop()!
    if (seen.has(id)) throw new Error('Repeated scene node')
    seen.add(id)
    const node = doc.nodes[id]!
    if (node.children) pending.push(...node.children)
    if (node.mesh === undefined) continue
    const copies = drawnCopies(node, doc)
    if (!copies) continue
    drawnTriangles += counts[node.mesh]! * copies
    drawGroups += doc.meshes[node.mesh]!.primitives.length
  }
  if (!Number.isSafeInteger(drawnTriangles) || drawnTriangles < 0)
    throw new Error('Invalid triangle count')
  const views = new Set(
    (doc.accessors ?? []).flatMap((a) => (a.bufferView === undefined ? [] : [a.bufferView])),
  )
  // Draco accessors have no uncompressed bufferView. Charge their decoded streams
  // to residency even though the storage limit applies to the compressed GLB.
  let geometryBytes = [...views].reduce((n, i) => n + doc.bufferViews[i]!.byteLength, 0)
  for (const accessor of doc.accessors ?? []) {
    if (accessor.bufferView !== undefined) continue
    const { type, componentType, count } = accessor
    const width = type === 'SCALAR' ? 1 : Number(type.at(-1))
    const bytes = componentType <= 5121 ? 1 : componentType <= 5123 ? 2 : 4
    geometryBytes += count * (type.startsWith('MAT') ? width * width : width) * bytes
  }
  return {
    storedTriangles: counts.reduce((a, b) => a + b, 0),
    drawnTriangles,
    drawGroups,
    storedBytes: bytes.byteLength,
    geometryBytes,
  }
}
