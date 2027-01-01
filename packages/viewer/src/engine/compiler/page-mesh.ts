import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  BatchedMesh,
  Box3,
  BufferAttribute,
  BufferGeometry,
  type Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  Sphere,
  StaticDrawUsage,
  Vector3,
} from 'three'
import { materialCastsShadow } from '../../lib/material-shadow'
import { sortBatchByGeometryThenDepth } from '../../lib/shared-batch-builds'
import { bindSurfaceDepth } from '../../lib/surface-depth'
import { type MergedRange, mergePage } from './merged-page'
import {
  glassSortPoint,
  mergesPage,
  separate,
  sortedAlone,
  sortedBatch,
  wallOrOpening,
} from './page-limits'
import { mergedGeometry, type PageBuffers } from './page-worker'
import { type CompilerTemplateSource, compilerTemplates, primitiveRanges } from './template-batch'
import type { CompilerPrimitive } from './types'

export type Cell = { key: string; group: Group; bounds: Box3; pages: Set<number> }
/** Boxes in the world's axes, before the storey's own position: every part, and those that show. */
export type DrawnBounds = { all: Box3; shown: Box3 }
export type Page = {
  alternate?: BatchedMesh
  splitCount: number
  ranges?: Map<string, MergedRange>
  id: number
  bucket: string
  cell: Cell
  entries: Map<string, CompilerPrimitive>
  mesh: BatchedMesh | InstancedMesh | Mesh
  bounds: Box3
  drawn?: DrawnBounds
}

const scratch = new Vector3()
const reflectX = new Matrix4().makeScale(-1, 1, 1)
const current = new Matrix4()

export function partBox(part: PlainMeshPart, matrix: Matrix4): Box3 {
  return new Box3(
    new Vector3(...part.bounds.slice(0, 3)),
    new Vector3(...part.bounds.slice(3)),
  ).applyMatrix4(matrix)
}

export function drawBounds(entry: CompilerPrimitive, matrix: Matrix4) {
  const box = partBox(entry.part, matrix)
  if (entry.pickVolume && entry.frame) {
    const frame = matrix.clone().multiply(entry.matrix.clone().invert()).multiply(entry.frame)
    box.union(entry.pickVolume.box.clone().applyMatrix4(frame))
  }
  return box
}

export function cellMatrix(cell: Cell, matrix: Matrix4): Matrix4 {
  const result = matrix.clone()
  result.elements[12]! -= cell.group.position.x
  result.elements[14]! -= cell.group.position.z
  return result
}

function disposePageMesh(mesh: Mesh, merged: boolean) {
  // Geometry disposal alone leaves WebGPU render objects listening to the shared
  // material. Retire the mesh too. Only merged geometry belongs to a plain mesh.
  mesh.dispose()
  if (merged) mesh.geometry.dispose()
}

export function disposePage(page: Page) {
  page.alternate?.dispose()
  disposePageMesh(page.mesh, !!page.ranges)
}

function pageInstances(shape: BufferGeometry, first: CompilerPrimitive, count: number) {
  const mesh = new InstancedMesh(shape, first.material, count)
  mesh.instanceMatrix.setUsage(StaticDrawUsage)
  // r187 does not support negative instance scales. Put the common reflection
  // on the object, so the renderer and linked copies agree on the front face.
  if (first.matrix.determinant() < 0) mesh.scale.x = -1
  mesh.matrixAutoUpdate = false
  mesh.updateMatrix()
  return Object.assign(mesh, { getVisibleAt: (id: number) => id >= 0 && id < mesh.count })
}

/** The same shape with its triangles wound the other way, for a pose that mirrors it. */
export function mirroredGeometry(source: BufferGeometry): BufferGeometry {
  const geometry = new BufferGeometry()
  if (source.index) {
    // Only triangle winding changes. The two CPU shapes own separate
    // attributes (and lifetimes) but share the immutable vertex arrays.
    for (const [name, attr] of Object.entries(source.attributes))
      geometry.setAttribute(name, new BufferAttribute(attr.array, attr.itemSize, attr.normalized))
    const flipped = source.index.array.slice() as Uint16Array | Uint32Array
    for (let i = 0; i + 2 < flipped.length; i += 3) {
      const tmp = flipped[i + 1]!
      flipped[i + 1] = flipped[i + 2]!
      flipped[i + 2] = tmp
    }
    geometry.setIndex(new BufferAttribute(flipped, 1))
  } else {
    for (const [name, attr] of Object.entries(source.attributes)) {
      const { itemSize, count } = attr
      const flipped = attr.array.slice()
      for (let v = 0; v + 2 < count; v += 3) {
        const b = (v + 1) * itemSize
        const c = (v + 2) * itemSize
        for (let k = 0; k < itemSize; k++) {
          const tmp = flipped[b + k]!
          flipped[b + k] = flipped[c + k]!
          flipped[c + k] = tmp
        }
      }
      geometry.setAttribute(name, new BufferAttribute(flipped, itemSize, attr.normalized))
    }
  }
  geometry.boundingBox = source.boundingBox ? source.boundingBox.clone() : null
  geometry.boundingSphere = source.boundingSphere ? source.boundingSphere.clone() : null
  geometry.userData = { ...source.userData }
  return geometry
}

/** Copies of one shape stay together, so WebGPU draws them with one instanced call. */
function groupedByShape(
  entries: Map<string, CompilerPrimitive>,
  shapeOf: (entry: CompilerPrimitive) => string,
) {
  const shapes = new Map<string, [string, CompilerPrimitive][]>()
  for (const pair of entries) {
    const shape = shapeOf(pair[1])
    const list = shapes.get(shape)
    if (list) list.push(pair)
    else shapes.set(shape, [pair])
  }
  return new Map([...shapes.values()].flat())
}

/** What the renderer culls and sorts the page by, from the box of what it holds. */
export function syncPageBounds({ mesh, alternate, bounds, cell }: Page) {
  if (!(mesh instanceof BatchedMesh || mesh instanceof InstancedMesh)) return
  mesh.boundingBox ??= new Box3()
  mesh.boundingBox.copy(bounds).translate(scratch.copy(cell.group.position).negate())
  if (mesh.scale.x < 0) mesh.boundingBox.applyMatrix4(reflectX)
  mesh.boundingSphere = mesh.boundingBox.getBoundingSphere(mesh.boundingSphere ?? new Sphere())
  if (mesh instanceof BatchedMesh) sortByDrawnParts(mesh)
  if (!alternate) return
  alternate.boundingBox = (alternate.boundingBox ?? new Box3()).copy(mesh.boundingBox)
  alternate.boundingSphere = (alternate.boundingSphere ?? new Sphere()).copy(mesh.boundingSphere)
  sortByDrawnParts(alternate)
}

/**
 * Three culls a batch by its own sphere but sorts it by its geometry's, which holds the shapes as
 * authored, around the origin. Unshared, pages are drawn in no order and hidden pixels are lit.
 */
function sortByDrawnParts(mesh: BatchedMesh) {
  mesh.geometry.boundingSphere = mesh.boundingSphere
}

/**
 * Stored instance matrices are float32. A visibility change must not dirty the transform texture
 * (or every linked template) just to write the same pose. Returns whether it wrote one.
 */
export function placeInstance(
  mesh: BatchedMesh | InstancedMesh,
  id: number,
  next: Matrix4,
): boolean {
  if (mesh.scale.x < 0) next.premultiply(reflectX)
  mesh.getMatrixAt(id, current)
  if (!current.elements.some((value, i) => value !== Math.fround(next.elements[i]!))) return false
  mesh.setMatrixAt(id, next)
  if (mesh instanceof InstancedMesh) mesh.instanceMatrix.needsUpdate = true
  return true
}

/** Exchange two slots of an instanced page with the owners they are read by. */
export function swapInstances(mesh: InstancedMesh, a: number, b: number) {
  const moved = new Matrix4()
  mesh.getMatrixAt(a, moved)
  mesh.getMatrixAt(b, current)
  mesh.setMatrixAt(a, current)
  mesh.setMatrixAt(b, moved)
  const { instanceKeys, nodeIds, subIds } = mesh.userData
  for (const values of [instanceKeys, nodeIds, subIds]) {
    const value = values[a]
    values[a] = values[b]
    values[b] = value
  }
}

/** The face map linked copies of the page read. Resolved when asked, against the committed entries. */
function templateSource(
  mesh: Mesh,
  entries: Map<string, CompilerPrimitive>,
  ranges: Map<string, MergedRange> | undefined,
  shapeOf: (entry: CompilerPrimitive) => BufferGeometry,
): CompilerTemplateSource {
  const slots = mesh instanceof BatchedMesh || mesh instanceof InstancedMesh
  const template: CompilerTemplateSource = {
    ranges: [],
    instances: [],
    tier: entries.values().next().value!.visualLevel ?? 0,
  }
  const sources =
    mesh instanceof InstancedMesh
      ? (mesh.userData.instanceKeys as string[])
          .slice(0, mesh.count)
          .map((key) => entries.get(key)!)
      : entries.values()
  for (const entry of sources) {
    const faces = primitiveRanges(entry, ranges?.get(entry.key)?.start ?? 0)
    if (slots) template.instances.push({ key: entry.key, geometry: shapeOf(entry), ranges: faces })
    else template.ranges.push(...faces)
  }
  return template
}

type PageSource = {
  id: number
  bucket: string
  cell: Cell
  /** The authored shape. */
  shape(entry: CompilerPrimitive): BufferGeometry
  /** The shape an instance matrix of this handedness draws right side out. */
  posedShape(entry: CompilerPrimitive): { key: string; geometry: BufferGeometry }
  pose(entry: CompilerPrimitive): Matrix4
  sorted(parts: number): void
}

/** Builds the drawable of one page. Throws without leaving a buffer behind. */
export function buildPage(
  source: Map<string, CompilerPrimitive>,
  { id, bucket, cell, shape, posedShape, pose, sorted }: PageSource,
  buffers?: PageBuffers,
): Page {
  const first = source.values().next().value!
  const shapes = new Map<string, BufferGeometry>()
  let vertices = 0,
    indices = 0
  for (const entry of source.values()) {
    const { key, geometry } = posedShape(entry)
    if (shapes.has(key)) continue
    shapes.set(key, geometry)
    vertices += geometry.getAttribute('position').count
    indices += geometry.index?.count ?? 0
  }
  const merged = buffers
    ? { mesh: new Mesh(mergedGeometry(buffers), first.material), ranges: new Map(buffers.ranges) }
    : mergesPage(source)
      ? mergePage(source, shape, cell.group.position)
      : undefined
  const mesh =
    merged?.mesh ??
    (separate(first) || sortedAlone(first)
      ? new Mesh(shape(first), first.material)
      : shapes.size === 1 && !wallOrOpening(first)
        ? pageInstances(shape(first), first, source.size)
        : new BatchedMesh(source.size, vertices, indices, first.material))
  const entries =
    mesh instanceof BatchedMesh ? groupedByShape(source, (entry) => posedShape(entry).key) : source
  if (mesh instanceof BatchedMesh) {
    if (!wallOrOpening(first)) {
      // Unsorted, contiguous copies merge into instanced draws. Many low-poly neighbours
      // cost more to test one by one than to submit together.
      mesh.sortObjects = false
      mesh.perObjectFrustumCulled = source.size >= 32 || vertices / shapes.size >= 1024
    } else if (sortedBatch(first))
      // Transmission can use an opaque material flag. Sort the visible draw ranges, never
      // the instance table: ray and part addresses must survive a camera reversal.
      mesh.setCustomSort((list) => {
        sorted(list.length)
        list.sort((a, b) => b.z - a.z)
      })
    else mesh.setCustomSort(sortBatchByGeometryThenDepth)
  }
  bindSurfaceDepth(mesh, first.material)
  mesh.name = 'compiled-page'
  mesh.castShadow = (first.part.castShadow ?? false) && materialCastsShadow(first.material)
  mesh.receiveShadow = first.part.receiveShadow ?? false
  mesh.renderOrder = first.part.renderOrder ?? 0
  mesh.frustumCulled = true
  mesh.userData = {
    pageId: id,
    nodeIds: [],
    subIds: [],
    compilerMerged: !!merged,
    compilerPage: true,
    pascalExport: 'strip',
    // The compiler reports its pages' shadow changes itself (`onShadowsChanged`, publication).
    shadowNeutral: true,
  }
  if (mesh instanceof InstancedMesh) {
    // The linked-level collector reads owners in current GPU order.
    mesh.userData.instanceKeys = []
    Object.defineProperty(mesh.userData, 'instanceOwners', {
      get: () =>
        (mesh.userData.instanceKeys as string[]).slice(0, mesh.count).map((key) => {
          const entry = entries.get(key)!
          return { nodeId: entry.nodeId, address: entry.address, partId: entry.part.partId }
        }),
    })
  }
  // Only linked pages need a second face map, so a load pays no per-instance cost for it.
  if (!separate(first) && !first.material.transparent)
    compilerTemplates.set(mesh, () => templateSource(mesh, entries, merged?.ranges, shape))
  const bounds = new Box3()
  const geometries = new Map<string, number>()
  let slot = 0
  try {
    for (const entry of entries.values()) {
      let instance = slot++
      const matrix = pose(entry)
      if (mesh instanceof BatchedMesh) {
        const { key } = posedShape(entry)
        let geometryId = geometries.get(key)
        if (geometryId === undefined) {
          geometryId = mesh.addGeometry(shapes.get(key)!)
          geometries.set(key, geometryId)
        }
        instance = mesh.addInstance(geometryId)
        mesh.setMatrixAt(instance, cellMatrix(cell, matrix))
        mesh.setVisibleAt(instance, entry.part.visible !== false)
      } else if (mesh instanceof InstancedMesh) {
        const placement = cellMatrix(cell, matrix)
        if (mesh.scale.x < 0) placement.premultiply(reflectX)
        mesh.setMatrixAt(instance, placement)
        mesh.userData.instanceKeys[instance] = entry.key
      } else if (!merged) {
        mesh.matrixAutoUpdate = false
        mesh.matrix.copy(cellMatrix(cell, matrix))
        mesh.visible = entry.part.visible !== false
      }
      mesh.userData.nodeIds[instance] = entry.nodeId
      mesh.userData.subIds[instance] = entry.address
      bounds.union(drawBounds(entry, matrix))
    }
  } catch (error) {
    disposePageMesh(mesh, !!merged)
    throw error
  }
  if (merged) {
    // A preview can be elsewhere when the page is built. Keep the bounds
    // of the baked buffer valid when its original indices are restored.
    const { geometry } = mesh
    geometry.computeBoundingBox()
    geometry.boundingSphere = geometry.boundingBox!.getBoundingSphere(new Sphere())
    if (sortedAlone(first)) {
      // Keep exactly the sort depth the individual slots had, including after a cell translation.
      const center = glassSortPoint(first, new Vector3()).sub(cell.group.position)
      const sphere = geometry.boundingSphere
      sphere.radius += sphere.center.distanceTo(center)
      sphere.center.copy(center)
    }
  }
  // Exact semantic rays run through cells and cached source BVHs, never the merged atlas.
  mesh.raycast = () => {}
  const page: Page = {
    id,
    bucket,
    cell,
    entries,
    mesh,
    bounds,
    splitCount: 0,
    ranges: merged?.ranges,
  }
  syncPageBounds(page)
  return page
}
