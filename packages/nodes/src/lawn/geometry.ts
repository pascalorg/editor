import type { GeometryContext, LawnBuild, LawnChunk, LawnNode } from '@pascal-app/core'
import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  Group,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  type Material,
  Mesh,
  type Object3D,
  Sphere,
  Vector3,
} from 'three'
import type { MeshStandardNodeMaterial } from 'three/webgpu'
import { disposeLawnBakeTexture } from './bake-textures'
import { lawnBladeMaterial, setLawnBladeDraw } from './blade-material'
import { lawnFlowerMaterial } from './flower-material'
import { type LawnDetailChunk, registerLawnDetail, unregisterLawnDetail } from './lod'
import { buildVisibleLawn, sanitizeLawnForRender } from './render-build'
import { noteLawnBuild } from './stroke-rebuild'
import { MID_ORDER, NEAR_ORDER, NEAR_TUFT } from './tuft-shape'
import { lawnGroundMaterial } from './turf-ground'

export type LawnMeshArrays = {
  positions: Float32Array
  normals: Float32Array
  colors: Float32Array
  indices: Uint32Array
}

export function lawnBufferGeometry(data: LawnMeshArrays): BufferGeometry {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(data.positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(data.normals, 3))
  geometry.setAttribute('color', new BufferAttribute(data.colors, 3))
  geometry.setIndex(new BufferAttribute(data.indices, 1))
  geometry.computeBoundingSphere()
  return geometry
}

export function lawnFlowerGeometry(data: LawnBuild['flowers']) {
  // Complete heads occupy contiguous triangle ranges. Their live draw can use the
  // vertices directly and pack normals and linear colours without an identity index.
  const geometry = new BufferGeometry()
  // Plain loops: `TypedArray.from` with a mapper took most of a flowering lawn's mesh build.
  const normals = new Int8Array(data.normals.length)
  for (let index = 0; index < normals.length; index++)
    normals[index] = Math.round((data.normals[index] ?? 0) * 127)
  const colors = new Uint8Array(data.colors.length)
  for (let index = 0; index < colors.length; index++)
    colors[index] = Math.round((data.colors[index] ?? 0) * 255)
  geometry.setAttribute('position', new BufferAttribute(data.positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(normals, 3, true))
  geometry.setAttribute('color', new BufferAttribute(colors, 3, true))
  geometry.setAttribute('uv', new BufferAttribute(data.uv, 2, true))
  const roots = new Float32Array((data.positions.length / 3) * 4)
  let start = 0
  for (const [head, end] of data.headIndexEnds.entries()) {
    // The generator starts each stem with the two opposite corners at ground level.
    const at = start * 3
    const x = (data.positions[at]! + data.positions[at + 3]!) * 0.5
    const y = data.positions[at + 1]!
    const z = data.positions[at + 2]!
    for (let i = start; i < end; i++) {
      roots[i * 4] = x
      roots[i * 4 + 1] = y
      roots[i * 4 + 2] = z
      roots[i * 4 + 3] = head / data.count
    }
    start = end
  }
  geometry.setAttribute('lawnFlowerRoot', new BufferAttribute(roots, 4))
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  return geometry
}

// Both levels live in a single draw. The flat card spans the first and last
// rows of the near tuft, skipping the bend row and the crossing plane.
const tuftIndices = new Uint16Array([...NEAR_ORDER, ...MID_ORDER.map((i) => (i < 2 ? i : i + 2))])

function bladeGeometry(
  roots: InstancedBufferAttribute,
  traits: InstancedBufferAttribute,
  sphere: Sphere,
) {
  const geometry = new InstancedBufferGeometry()
  const positions = NEAR_TUFT
  const normals = new Float32Array(positions.length)
  for (let index = 2; index < normals.length; index += 3) normals[index] = 1
  geometry.setAttribute('position', new BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(normals, 3))
  geometry.setAttribute('lawnRootHeight', roots)
  geometry.setAttribute('lawnTraits', traits)
  geometry.setIndex(new BufferAttribute(tuftIndices, 1))
  geometry.setDrawRange(0, NEAR_ORDER.length)
  geometry.boundingSphere = sphere
  return geometry
}

function detailChunk(
  node: LawnNode,
  population: Pick<LawnBuild['blades'], 'rootHeight' | 'traits' | 'tuftWidthScale'>,
  chunk: Pick<LawnChunk, 'key' | 'count' | 'start'>,
  material: MeshStandardNodeMaterial,
): LawnDetailChunk {
  const bounds = new Box3()
  const point = new Vector3()
  let maxReach = node.height * 2
  for (let index = chunk.start; index < chunk.start + chunk.count; index++) {
    bounds.expandByPoint(point.fromArray(population.rootHeight, index * 4))
    const height = population.rootHeight[index * 4 + 3] ?? node.height
    const lean = population.traits[index * 4 + 1] ?? 0
    const width = population.traits[index * 4 + 3] ?? node.bladeWidth
    maxReach = Math.max(
      maxReach,
      height * (1 + lean * 1.6 + node.wind * 0.48) + (width * population.tuftWidthScale * 1.45) / 2,
    )
  }
  const sphere = bounds.getBoundingSphere(new Sphere())
  sphere.radius += maxReach
  const roots = new InstancedBufferAttribute(
    population.rootHeight.subarray(chunk.start * 4, (chunk.start + chunk.count) * 4),
    4,
  )
  const traits = new InstancedBufferAttribute(
    population.traits.subarray(chunk.start * 4, (chunk.start + chunk.count) * 4),
    4,
  )
  const mesh = new Mesh(bladeGeometry(roots, traits, sphere), material)
  mesh.name = `lawn-blades-near-${chunk.key}`
  mesh.onBeforeRender = () => setLawnBladeDraw(material, chunk.count)
  mesh.castShadow = false
  mesh.receiveShadow = true
  mesh.visible = false
  return { key: chunk.key, mesh, count: chunk.count, sphere, bounds }
}

/** Brush edits and full builds share the same root order and draw ranges. */
export function lawnChunkDetail(
  node: LawnNode,
  chunk: Pick<LawnChunk, 'key' | 'count'> & {
    rootHeight: Float32Array
    traits: Float32Array
  },
  material: MeshStandardNodeMaterial,
  tuftWidthScale: number,
): LawnDetailChunk {
  return detailChunk(
    node,
    {
      rootHeight: chunk.rootHeight,
      traits: chunk.traits,
      tuftWidthScale,
    },
    {
      key: chunk.key,
      start: 0,
      count: chunk.count,
    },
    material,
  )
}

export function lawnGroundGeometry(base: LawnBuild['base']): BufferGeometry {
  const geometry = lawnBufferGeometry(base)
  if (base.cover) geometry.setAttribute('lawnCover', new BufferAttribute(base.cover, 1))
  if (base.edgeAlpha) geometry.setAttribute('lawnEdgeAlpha', new BufferAttribute(base.edgeAlpha, 1))
  return geometry
}

export function buildLawnGeometry(node: LawnNode, ctx?: Partial<GeometryContext>): Group {
  const started = performance.now()
  const renderNode = sanitizeLawnForRender(node)
  const result = new Group()
  result.name = 'lawn-geometry'
  const built = buildVisibleLawn(renderNode, ctx)
  if (!built) return result
  const group = new Group()
  group.name = 'lawn-detail'
  result.add(group)
  const turf = lawnGroundMaterial(renderNode, !!built.base.cover, !!built.base.edgeAlpha)
  const ground = new Mesh(lawnGroundGeometry(built.base), turf.material)
  ground.name = 'lawn-ground'
  ground.receiveShadow = true
  group.add(ground)
  let blades: MeshStandardNodeMaterial | undefined
  const chunks: LawnDetailChunk[] = built.blades.chunks.map((chunk) => {
    blades ??= lawnBladeMaterial(renderNode, built.blades.tuftWidthScale)
    const detail = detailChunk(renderNode, built.blades, chunk, blades)
    group.add(detail.mesh)
    return detail
  })
  let flowers: Mesh | undefined
  if (built.flowers.count > 0) {
    const geometry = lawnFlowerGeometry(built.flowers)
    flowers = new Mesh(geometry, lawnFlowerMaterial())
    flowers.name = 'lawn-flowers'
    flowers.castShadow = false
    flowers.receiveShadow = true
    flowers.visible = false
    group.add(flowers)
  }
  registerLawnDetail({
    group,
    chunks,
    flowers,
    headIndexEnds: built.flowers.headIndexEnds,
    live: {
      nodeId: renderNode.id,
      strokes: renderNode.strokes,
      ground,
      groundPainted: !!built.base.cover,
      groundChunks: new Map(),
      groundMaterial: turf.material,
      blades,
      tuftWidthScale: built.blades.tuftWidthScale,
    },
  })
  result.userData.lawn = built.facts
  noteLawnBuild(renderNode.id, performance.now() - started)
  return result
}

const disposed = new WeakSet<Object3D>()
export function disposeLawnGeometry(group: Object3D): void {
  if (disposed.has(group)) return
  disposed.add(group)
  const geometries = new Set<BufferGeometry>()
  const materials = new Set<Material>()
  group.traverse((object) => {
    unregisterLawnDetail(object)
    if (!(object instanceof Mesh)) return
    geometries.add(object.geometry)
    for (const material of Array.isArray(object.material) ? object.material : [object.material])
      materials.add(material)
  })
  for (const geometry of geometries) geometry.dispose()
  for (const material of materials) {
    disposeLawnBakeTexture(material)
    material.dispose()
  }
}

export { updateLawnLOD } from './lod'
