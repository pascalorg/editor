import {
  BatchedMesh,
  type BufferAttribute,
  BufferGeometry,
  InstancedMesh,
  type InterleavedBuffer,
  InterleavedBufferAttribute,
  type Material,
  Mesh,
} from 'three'
import { SCENE_LAYER } from '../layers'

type Loose = Record<string, any>
type Constructor = new (...args: any[]) => any

/** What a pipeline is made for: a mesh with one of its materials. */
export type DrawSource = {
  object: Mesh
  geometry: BufferGeometry
  material: Material
  /** The layers it is drawn on, which a culled mesh is off for now. */
  mask: number
}

const ids = new WeakMap<object, number>()
let nextId = 0
/** The material of a ring fade is a `Proxy` with the uuid of its source, so uuids do not tell. */
function identity(value: object): number {
  const id = ids.get(value) ?? nextId++
  ids.set(value, id)
  return id
}

/** A triangle with the vertex buffers of `source`: the same layout, none of the data. */
export function proxyGeometry(source: BufferGeometry): BufferGeometry {
  const geometry = new BufferGeometry()
  const sharedBuffers = new Map<InterleavedBuffer, InterleavedBuffer>()
  for (const [name, attribute] of Object.entries(source.attributes) as [string, Loose][]) {
    if (attribute.isInterleavedBufferAttribute) {
      const data: InterleavedBuffer = attribute.data
      let buffer = sharedBuffers.get(data)
      if (!buffer) {
        const { array, stride, usage, constructor: Buffer } = data as Loose
        buffer = new (Buffer as Constructor)(
          new array.constructor(stride * 3),
          stride,
        ) as InterleavedBuffer
        sharedBuffers.set(data, buffer.setUsage(usage))
      }
      geometry.setAttribute(
        name,
        new InterleavedBufferAttribute(
          buffer,
          attribute.itemSize,
          attribute.offset,
          attribute.normalized,
        ),
      )
    } else geometry.setAttribute(name, emptyAttribute(attribute))
  }
  if (source.index)
    geometry.setIndex(
      emptyAttribute(source.index, 3, source.index.array.constructor as Constructor),
    )
  return geometry
}

/**
 * The type that the numbers of `attribute` have once Three has uploaded them: it widens the small
 * integers and keeps the wider array. A mesh that was never drawn still has the one of before, and
 * its draw will not: a vertex format from that one finds nothing, or does not exist.
 */
function uploadedArray({ array, data, normalized }: Loose): Constructor {
  const Kind = (data ? data.array : array).constructor
  if (normalized || data) return Kind
  if (Kind === Int8Array || Kind === Int16Array) return Int32Array
  if (Kind === Uint8Array || Kind === Uint16Array) return Uint32Array
  return Kind
}

function emptyAttribute(source: Loose, count = 3, Kind = uploadedArray(source)): BufferAttribute {
  const { itemSize, normalized } = source
  const attribute = new (source.constructor as Constructor)(
    new Kind(itemSize * count),
    itemSize,
    normalized,
  )
  attribute.usage = source.usage
  attribute.gpuType = source.gpuType
  return attribute
}

/**
 * How many instances the shader itself declares, or 0. Three binds the matrices as vertex buffers
 * while all of them fit in eight (`canReferenceInstanceData`), else as an array of that length.
 */
function compiledInstances(
  { instanceMatrix, instanceColor }: InstancedMesh,
  geometry: BufferGeometry,
): number {
  // The matrices of this frame, and those of the last one where a pass writes motion.
  const buffers = Object.keys(geometry.attributes).length + (instanceColor ? 3 : 2)
  return buffers > 8 ? instanceMatrix.count : 0
}

/** A mesh that Three builds like the one of `source`, and that shares only its material with it. */
export function createProxy({ object, geometry, material, mask }: DrawSource): Mesh {
  const { instanceMatrix, instanceColor, _colorsTexture } = object as Loose
  const triangle = proxyGeometry(geometry)
  let proxy: Mesh
  if ((object as Loose).isInstancedMesh) {
    const instanced = new InstancedMesh(triangle, material, 1)
    const count = compiledInstances(object as InstancedMesh, geometry) || 3
    instanced.instanceMatrix = emptyAttribute(instanceMatrix, count) as never
    if (instanceColor) instanced.instanceColor = emptyAttribute(instanceColor) as never
    proxy = instanced
  } else if ((object as Loose).isBatchedMesh) {
    const batched = new BatchedMesh(1, 3, 3, material)
    batched.geometry = triangle
    if (_colorsTexture) (batched as Loose)._initColorsTexture()
    proxy = batched
  } else proxy = new Mesh(triangle, material)
  proxy.name = object.name
  proxy.castShadow = object.castShadow
  proxy.receiveShadow = object.receiveShadow
  proxy.layers.mask = mask
  // Compiled pages have getters there that list all their instances: read through, not copied.
  proxy.userData = Object.create(object.userData)
  proxy.matrixAutoUpdate = proxy.matrixWorldAutoUpdate = false
  // Its determinant picks the front face.
  proxy.matrixWorld.copy(object.matrixWorld)
  return proxy
}

export function isSupported({ object, geometry }: DrawSource): boolean {
  const { isMesh, isSkinnedMesh, morphTexture } = object as Loose
  return !(
    !isMesh ||
    isSkinnedMesh ||
    morphTexture ||
    !geometry.attributes.position ||
    Object.keys(geometry.morphAttributes).length
  )
}

function attributeKey(attribute: Loose, buffers: object[]): string {
  const { itemSize, normalized, gpuType, data, offset } = attribute
  const kind = attribute.constructor.name
  const array = uploadedArray(attribute).name
  let key = `${itemSize}${normalized ? 'n' : ''}${array}${gpuType ?? ''}`
  // Three only reads the array of these two, which most geometries mix.
  if (!/^(Float32)?BufferAttribute$/.test(kind)) key += kind
  if (data) {
    let slot = buffers.indexOf(data)
    if (slot < 0) slot = buffers.push(data) - 1
    key += `@${slot}:${data.stride}:${offset}${data.isInstancedInterleavedBuffer ? 'i' : ''}`
  }
  return key
}

/**
 * Equal for two draws whose proxies are the same to Three. It costs no render object, so the many
 * meshes that share a material and a layout can be told from the first one.
 */
export function drawSignature({ object, geometry, material, mask }: DrawSource): string {
  const { isInstancedMesh, isBatchedMesh, instanceMatrix, instanceColor, _colorsTexture } =
    object as Loose
  const buffers: object[] = []
  let key = `${identity(material)}v${material.version}`
  key += object.receiveShadow ? 'r' : ''
  key += object.castShadow ? 'c' : ''
  key += object.matrixWorld.determinantAffine() < 0 ? 'm' : ''
  // Some builds ask for the scene layer and for the slot of the glass.
  key += mask & (1 << SCENE_LAYER) ? 's' : ''
  key += `|${object.userData.slotId ?? ''}|`
  if (isInstancedMesh) {
    const count = compiledInstances(object as InstancedMesh, geometry)
    key += `i${count || ''}${attributeKey(instanceMatrix, buffers)}`
    if (instanceColor) key += `+${attributeKey(instanceColor, buffers)}`
  } else if (isBatchedMesh) key += _colorsTexture ? 'b+' : 'b'
  for (const name in geometry.attributes)
    key += `|${name}${attributeKey(geometry.attributes[name] as Loose, buffers)}`
  return key
}
