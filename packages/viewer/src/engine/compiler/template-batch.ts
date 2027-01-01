import {
  BatchedMesh,
  BufferAttribute,
  BufferGeometry,
  InstancedMesh,
  LessEqualDepth,
  Material,
  Matrix4,
  type Mesh,
  NoBlending,
  NormalBlending,
  Object3D,
  StaticDrawUsage,
} from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { linkedDrawState } from '../../lib/batch-upload-state'
import { bindSurfaceDepth, runsForeignCallback } from '../../lib/surface-depth'
import { samplesBackdrop } from './page-limits'
import { classifyStaticPart, type PartRange, SHADOW_PASS } from './part-policy'
import { TemplateSlots } from './template-pool'
import type { CompilerPrimitive, TemplatePart, TemplatePool, TemplateRange } from './types'

/** Material changes that move a linked group back to the original draw path. */
export function requiresNativeGroup(material: Material): boolean {
  return !!(
    material.transparent ||
    samplesBackdrop(material) ||
    material.userData.isOpeningGlass ||
    material.userData.isGlass ||
    material.alphaTest ||
    material.alphaHash ||
    material.alphaToCoverage ||
    ('displacementMap' in material && material.displacementMap) ||
    ('alphaMap' in material && material.alphaMap) ||
    ('alphaTestNode' in material && material.alphaTestNode) ||
    ('opacityNode' in material && material.opacityNode) ||
    ('maskNode' in material && material.maskNode) ||
    ('depthNode' in material && material.depthNode) ||
    (material.blending !== NormalBlending && material.blending !== NoBlending) ||
    material.depthFunc !== LessEqualDepth ||
    !material.depthWrite ||
    !material.depthTest ||
    !material.colorWrite ||
    material.stencilWrite ||
    material.polygonOffset ||
    material.opacity !== 1
  )
}
export type CompilerTemplateSource = {
  tier: 0 | 1 | 2
  ranges: TemplateRange[]
  instances: { key: string; geometry: BufferGeometry; ranges: TemplateRange[] }[]
}

// Keep the original, unmirrored shapes out of serializable Object3D.userData.
// Weak keys retire the lookup with a failed build or a replaced page.
export const compilerTemplates = new WeakMap<Mesh, () => CompilerTemplateSource>()

export function primitiveRanges(entry: CompilerPrimitive, start: number): TemplateRange[] {
  const { nodeId, address, part } = entry
  const partId = part.partId
  return part.pickRanges?.length
    ? part.pickRanges.map((range) => ({
        start: start + range.start,
        count: range.count,
        sourceStart: range.start,
        nodeId,
        address,
        partId: range.subId,
      }))
    : [{ start, count: part.indices?.length ?? part.positions.length / 3, nodeId, address, partId }]
}

/** Count the backing buffers, including any reserved tail beyond the live draw range.
 * Interleaved attributes share one upload. */
export function geometryUploadBytes(geometry: BufferGeometry) {
  const buffers = new Set(Object.values(geometry.attributes).map((a) => ('data' in a ? a.data : a)))
  if (geometry.index) buffers.add(geometry.index)
  let bytes = 0
  for (const buffer of buffers) bytes += buffer.array.byteLength
  return bytes
}

// Keep slot state off serializable userData. The publisher stages replacements
// before rebinding a retained mesh, including its semantic map.
const activePools = new WeakMap<Mesh, TemplateSlots>()

export function rebindTemplateBatch(batch: Mesh, pool: TemplatePool, parentWorld: Matrix4) {
  const inverse = new Matrix4().multiplyMatrices(parentWorld, batch.matrix).invert()
  activePools.get(batch)!.bind(pool, inverse)
}

/** buildDrawLists separates shape, material, pass and winding before publication. */
export function createTemplateBatch(
  pool: TemplatePool,
  geometry: BufferGeometry,
  material: Material,
  parentWorld: Matrix4,
  borrow = false,
) {
  const first = pool.slots[0]!
  const part = first.part
  const inverse = parentWorld.clone().invert()
  const matrix = new Matrix4().fromArray(first.matrix).premultiply(inverse)
  const mesh = new InstancedMesh(borrow ? geometry : geometry.clone(), material, pool.slots.length)
  if (!borrow) mesh.addEventListener('dispose', () => mesh.geometry.dispose())
  // The page these parts come from lifts a finish off the surface under it, and so does its copy.
  bindSurfaceDepth(mesh, material)
  try {
    mesh.instanceMatrix.setUsage(StaticDrawUsage)
    // Keep translations local and factor the common reflection onto the draw.
    mesh.position.setFromMatrixPosition(matrix)
    if (matrix.determinant() < 0) mesh.scale.x = -1
    mesh.updateMatrix()
    inverse.premultiply(mesh.matrix.clone().invert())
    mesh.name = 'linked-template'
    mesh.userData.linkedTemplate = true
    mesh.userData.pascalExport = 'strip'
    mesh.layers.mask = part.layerMask
    mesh.castShadow = !!(part.passMask & SHADOW_PASS)
    mesh.receiveShadow = part.receiveShadow
    mesh.renderOrder = part.renderOrder
    mesh.frustumCulled = true
    const slots = new TemplateSlots(mesh, pool)
    slots.bind(pool, inverse)
    activePools.set(mesh, slots)
    const raycast = mesh.raycast.bind(mesh)
    mesh.raycast = (ray, hits) => {
      const start = hits.length
      raycast(ray, hits)
      for (let i = start; i < hits.length; i++) {
        const hit = hits[i]!
        const semantic = slots.hit(hit.instanceId!, hit.faceIndex!)
        if (semantic) Object.assign(hit, { semantic })
      }
    }
    const batch = Object.assign(mesh, {
      instanceCount: pool.slots.length,
      getVisibleAt: (id: number) => slots.visible(id),
      setVisibleAt(id: number, show: boolean) {
        slots.setVisible(id, show)
        return this
      },
      getGeometryRangeAt(id: number) {
        if (id !== 0) throw new RangeError('Invalid template geometry')
        const { drawRange, index, attributes } = mesh.geometry
        return {
          start: drawRange.start,
          count: Math.min(drawRange.count, (index ?? attributes.position!).count - drawRange.start),
        }
      },
    })
    // LinkedLevelSystem's resident map is typed as BatchedMesh. It consumes
    // only the stable slot API above. Never set isBatchedMesh on a dense draw.
    return batch as typeof batch & BatchedMesh
  } catch (error) {
    mesh.dispose()
    throw error
  }
}

/** Bake one indexed prototype for all repeated floors. */
export function mergeTemplateGeometry(
  parts: readonly TemplatePart[],
  geometryFor: (key: string) => BufferGeometry,
) {
  const ranges: TemplateRange[] = []
  const matrix = new Matrix4()
  let offset = 0
  if (!parts.length) throw new RangeError('Empty template page')
  const inputs = parts.map((part) => {
    const source = geometryFor(part.key)
    const { start } = source.drawRange
    const available = source.index?.count ?? source.getAttribute('position')?.count ?? 0
    const count = Math.min(source.drawRange.count, available - start)
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isSafeInteger(count) ||
      count < 3 ||
      count % 3
    )
      throw new RangeError('Invalid template draw range')
    const geometry = copyPartRanges(source, [{ start, count }])
    matrix.fromArray(part.localMatrix)
    geometry.applyMatrix4(matrix)
    if (matrix.determinant() < 0) {
      const index = geometry.index!
      for (let i = 0; i < count; i += 3) {
        const a = index.getX(i)
        index.setX(i, index.getX(i + 2))
        index.setX(i + 2, a)
      }
    }
    for (const range of part.ranges) ranges.push({ ...range, start: offset + range.start })
    offset += count
    return geometry
  })
  const geometry = mergeGeometries(inputs)
  if (!geometry) throw new Error('Incompatible linked prototype attributes')
  geometry.computeBoundingBox()
  const { min, max } = geometry.boundingBox!
  const part: TemplatePart = {
    ...parts[0]!,
    shapeKey: geometry.uuid,
    room: parts.every((p) => p.room === parts[0]!.room) ? parts[0]!.room : undefined,
    localMatrix: new Matrix4().elements,
    bounds: [min.x, min.y, min.z, max.x, max.y, max.z],
    ranges,
  }
  return { geometry, part }
}

/** Renderer-specific facts stop at this boundary. Groups only affect array materials. */
export function admitStaticMesh(
  mesh: Mesh,
  palette: readonly (Material | undefined)[],
  grouped = Array.isArray(mesh.material),
  splitSorted = false,
) {
  const { geometry } = mesh
  const position = geometry.getAttribute('position')
  const instanced = mesh as InstancedMesh
  return classifyStaticPart({
    elements: geometry.index?.count ?? position?.count ?? 0,
    drawRange: geometry.drawRange,
    groups: grouped ? geometry.groups : undefined,
    splitSorted,
    animated: mesh.userData.dynamicPart || mesh.animations.length > 0,
    deforming:
      'isSkinnedMesh' in mesh ||
      !!instanced.morphTexture ||
      !!instanced.instanceColor ||
      !!Object.keys(geometry.morphAttributes).length ||
      !position ||
      position.itemSize !== 3 ||
      Object.values(geometry.attributes).some(
        (a) => a.count !== position.count || a.itemSize > 4 || 'isInstancedBufferAttribute' in a,
      ),
    callbacks:
      (!(mesh instanceof BatchedMesh) &&
        (runsForeignCallback(mesh) || mesh.onBeforeShadow !== Object3D.prototype.onBeforeShadow)) ||
      mesh.onAfterShadow !== Object3D.prototype.onAfterShadow ||
      linkedDrawState(mesh).onAfterRender !== Object3D.prototype.onAfterRender ||
      !!(mesh.customDepthMaterial || mesh.customDistanceMaterial),
    castShadow: mesh.castShadow,
    materials: palette.map(
      (material) =>
        material && {
          key: material.uuid,
          transparent: material.transparent,
          visible: material.visible,
          backdrop: splitSorted ? requiresNativeGroup(material) : samplesBackdrop(material),
          unsupported:
            !!material.clippingPlanes?.length ||
            'isShaderMaterial' in material ||
            material.onBeforeCompile !== Material.prototype.onBeforeCompile ||
            material.onBeforeRender !== Material.prototype.onBeforeRender ||
            (!splitSorted && !!(material as { displacementMap?: unknown }).displacementMap) ||
            !!(material as { positionNode?: unknown }).positionNode ||
            !!(material as { vertexNode?: unknown }).vertexNode ||
            !!material.userData.editorHighlight ||
            (!splitSorted && (material.userData.isOpeningGlass || material.userData.isGlass)) ||
            mesh.userData.slotId === 'water',
        },
    ),
  })
}

/** Compact only referenced vertices, retaining every attribute and original triangle order. */
export function copyPartRanges(
  source: BufferGeometry,
  ranges: readonly PartRange[],
): BufferGeometry {
  const vertices = new Map<number, number>()
  const indices: number[] = []
  const count = source.getAttribute('position').count
  for (const range of ranges) {
    for (let i = range.start; i < range.start + range.count; i++) {
      const vertex = source.index?.getX(i) ?? i
      if (!Number.isInteger(vertex) || vertex < 0 || vertex >= count)
        throw new RangeError('Invalid template index')
      if (!vertices.has(vertex)) vertices.set(vertex, vertices.size)
      indices.push(vertices.get(vertex)!)
    }
  }
  const geometry = new BufferGeometry()
  for (const [name, attribute] of Object.entries(source.attributes)) {
    const data = new Float32Array(vertices.size * attribute.itemSize)
    let offset = 0
    // Component accessors also decode normalized, interleaved and half-float input.
    for (const vertex of vertices.keys()) {
      data[offset++] = attribute.getX(vertex)
      if (attribute.itemSize > 1) data[offset++] = attribute.getY(vertex)
      if (attribute.itemSize > 2) data[offset++] = attribute.getZ(vertex)
      if (attribute.itemSize > 3) data[offset++] = attribute.getW(vertex)
    }
    geometry.setAttribute(name, new BufferAttribute(data, attribute.itemSize))
  }
  geometry.setIndex(indices)
  return geometry
}
