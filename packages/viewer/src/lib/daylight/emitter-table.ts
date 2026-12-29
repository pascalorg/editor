import { type InstancedBufferAttribute, type Object3D, Vector4 } from 'three'
import { attribute, materialEmissive, select, smoothstep, uniform, vec3 } from 'three/tsl'
import type { Node } from 'three/webgpu'
import { daylightUniforms } from './runtime'

export const EMITTER_ATTRIBUTE = 'daylightEmitter'
type Placement = { attribute: InstancedBufferAttribute; slot: number }
export type EmitterHandle = {
  readonly generation: number
  readonly source: Object3D
  readonly radiance: Vector4
  readonly placement?: Placement
}

const handles = new WeakMap<Object3D, EmitterHandle>()
const slots = new WeakMap<InstancedBufferAttribute, Map<number, EmitterHandle>>()
let emitterVersion = 0

/**
 * For the render bundles, which record many draws at once. A draw of the beauty pass needs no epoch
 * for its lamp: `DrawRecord` follows the attribute, and the value of `objectEmission`.
 */
export function getEmitterVersion() {
  return emitterVersion
}

/** The compiler owns the optional attribute and installs it on its draw geometry. The source
 * stays pickable and can draw the same state directly while waiting for the page to publish. */
export function manageEmitter(source: Object3D, generation: number, placement?: Placement) {
  const prior = handles.get(source)
  if (placement) {
    const { attribute, slot } = placement
    if (
      attribute.itemSize !== 4 ||
      !(attribute.array instanceof Float32Array) ||
      !Number.isInteger(slot) ||
      slot < 0 ||
      slot >= attribute.count
    )
      throw new RangeError('Invalid emitter slot')
    const occupied = slots.get(attribute)?.get(slot)
    if (occupied && occupied !== prior) releaseEmitter(occupied)
  }
  const radiance = prior?.radiance.clone() ?? new Vector4(1, 1, 1, 0)
  if (prior) releaseEmitter(prior)
  const handle = { source, generation, placement, radiance }
  handles.set(source, handle)
  if (placement) {
    const owners = slots.get(placement.attribute) ?? new Map()
    slots.set(placement.attribute, owners)
    owners.set(placement.slot, handle)
    publish(handle)
  }
  emitterVersion++
  return handle
}

export function managedEmitter(source: Object3D) {
  return handles.get(source)
}

function publish({ placement, radiance }: EmitterHandle) {
  if (!placement) return
  const { attribute, slot } = placement
  attribute.setXYZW(slot, radiance.x, radiance.y, radiance.z, radiance.w)
  attribute.addUpdateRange(slot * 4, 4)
  attribute.needsUpdate = true
}

export function releaseEmitter(handle: EmitterHandle) {
  if (handles.get(handle.source) !== handle) return
  handles.delete(handle.source)
  emitterVersion++
  if (handle.placement) {
    slots.get(handle.placement.attribute)?.delete(handle.placement.slot)
    handle.radiance.w = 0
    publish(handle)
  }
}

/** Linear RGB gain and switch. A switch-only write preserves the placement's authored gain. */
export function updateEmitter(
  handle: EmitterHandle,
  radiance: Vector4 | boolean,
  generation: number,
) {
  if (handle.generation !== generation || handles.get(handle.source) !== handle) return false
  const current = handle.radiance
  if (typeof radiance === 'boolean') {
    if (current.w === Number(radiance)) return false
    current.w = Number(radiance)
  } else {
    if (current.equals(radiance)) return false
    current.copy(radiance)
  }
  publish(handle)
  emitterVersion++
  return true
}

const unmanaged = new Vector4(1, 1, 1, -1)
const objectEmission = uniform(unmanaged).onObjectUpdate(({ object }) =>
  object ? (handles.get(object)?.radiance ?? unmanaged) : unmanaged,
)

export function emitterNode(ordinary: Node<'color'> | Node<'vec3'>, instanced: boolean) {
  const state = instanced ? attribute(EMITTER_ATTRIBUTE, 'vec4') : objectEmission
  const lum = materialEmissive.dot(vec3(0.2126, 0.7152, 0.0722)).max(1e-4)
  const lamp = materialEmissive
    .div(lum)
    .mul(smoothstep(0.02, 0.08, lum))
    .mul(state.rgb)
    .mul(state.w)
    .mul(daylightUniforms.emitterDisplay)
    .mul(daylightUniforms.emitterExpInv)
  return instanced ? lamp : select(state.w.lessThan(0), ordinary, lamp)
}
