import {
  Color,
  InstancedMesh,
  type Material,
  Matrix3,
  Matrix4,
  Mesh,
  Vector2,
  Vector3,
  Vector4,
} from 'three'
import { modelNormalMatrix, modelWorldMatrix, objectGroup, velocity } from 'three/tsl'
import type { Node } from 'three/webgpu'
import { renderArray } from './render-bundles-array-cache'
import type { Backend, Draw, ObjectBuffer, Uniform } from './render-bundles-types'

// Elect in actual replay order, across recordings. A turn can swap the first
// two buckets or clip the old leader entirely. Compare only the elected draw's
// own bytes before/after Three's FULL refresh, once per beauty pass.
export class Leader {
  fastVersion = 0
  private stamp = -1
  private first?: Copy
  private group?: object
  private stable?: boolean
  private readonly previous: Uint32Array
  private readonly individual: Uint8Array

  constructor(length: number, updates: Uniform[]) {
    this.previous = new Uint32Array(length)
    this.individual = new Uint8Array(length)
    // These callbacks are packed separately on every copy. A changing tint
    // or view matrix must not force a full refresh of the shared inputs.
    for (const { offset, itemSize } of updates) this.individual.fill(1, offset, offset + itemSize)
  }

  canSkip(copy: Copy, stamp: number) {
    const consecutive = copy.stamp === stamp - 1
    copy.stamp = stamp
    if (this.stamp !== stamp) {
      this.stamp = stamp
      this.first = copy
      this.group = copy.slot.group
      this.stable = consecutive ? undefined : false
      if (consecutive) this.previous.set(copy.words)
      return false
    }
    // A returning copy may have missed a change even if the leader is
    // unchanged today. Bring it up to date before trusting its packed state.
    if (!consecutive) return false
    if (this.stable === undefined) {
      const { slot, words } = this.first!
      this.stable = slot.group === this.group
      for (let i = 0; i < words.length; i++) {
        if (words[i] !== this.previous[i] && !this.individual[i]) {
          this.stable = false
          break
        }
      }
      if (!this.stable) this.fastVersion++
    }
    return this.stable
  }
}

export type Leaders = WeakMap<Material, WeakMap<object, Leader>>
export type Copy = {
  upload?: number
  leader: Leader
  stamp: number
  slot: { group?: object }
  words: Uint32Array
  buffer: ObjectBuffer
  updates: Uniform[]
  callbacks: Node[]
  samplers: ObjectBuffer[]
  after: boolean
  arrays: ObjectBuffer[]
}
function supportedAfter(node: Node) {
  return (
    node === velocity ||
    (node.type === 'EventNode' &&
      node.updateAfterType === 'object' &&
      'eventType' in node &&
      node.eventType === 'afterObject')
  )
}

// AO and velocity force FULL on each replay. Compare one draw per builder/material,
// propagating common changes while keeping per-object matrices independent.
export function repeatedInputs(
  backend: Backend,
  draws: Draw[],
  leaders: Leaders,
  instanceLeaders: Leaders,
) {
  const copies = new WeakMap<Draw, Copy>()
  for (const draw of draws) {
    // Member.check already validated static instance attributes and counts.
    if (draw.object.constructor !== Mesh && draw.object.constructor !== InstancedMesh) continue
    const state = draw.getNodeBuilderState()
    const groups = draw.getBindings()
    const local = groups.find((group) => group.name === 'object')
    // Samplers can precede the single object uniform block.
    const buffer = local?.bindings.find((binding) => binding.isNodeUniformsGroup)
    if (
      !local ||
      !buffer?.isNodeUniformsGroup ||
      local.bindings.some(
        (b) => b !== buffer && !(b.isSampler && b.textureNode && !b.store) && !renderArray(b),
      ) ||
      groups.some((g) => g !== local && g.name !== 'render')
    )
      continue
    const instanced = draw.object instanceof InstancedMesh
    const after = state.updateAfterNodes.some((n) => n !== velocity)
    if (
      state.updateBeforeNodes.some((n) => n.updateBeforeType === 'object') ||
      (after && (!instanced || !state.updateAfterNodes.every(supportedAfter)))
    )
      continue
    // Keep per-object callbacks and r187's own uniform packing and dirty ranges.
    const updates: Uniform[] = []
    const callbacks: Node[] = []
    const supported = state.updateNodes.every((node) => {
      if (
        node.updateType !== 'object' ||
        node === objectGroup ||
        node === modelWorldMatrix ||
        node === modelNormalMatrix ||
        node === velocity ||
        'isMaterialReferenceNode' in node ||
        ('object' in node && node.object != null && node.type === 'ReferenceNode')
      )
        return true
      callbacks.push(node)
      if (node.type === 'TextureNode' && 'isTextureNode' in node) return true
      if (
        node.type !== 'UniformNode' ||
        !('value' in node) ||
        !(
          typeof node.value === 'number' ||
          node.value instanceof Color ||
          node.value instanceof Vector2 ||
          node.value instanceof Vector3 ||
          node.value instanceof Vector4 ||
          node.value instanceof Matrix3 ||
          node.value instanceof Matrix4
        )
      )
        return false
      const slot = buffer.uniforms.find((u) => u.nodeUniform.node === node)
      if (!slot) return false
      updates.push(slot)
      return true
    })
    if (!supported) continue
    const samplers = local.bindings.filter((b) => b.isSampler)
    if (callbacks.length > updates.length && !samplers.length) continue
    const group = instanced ? instanceLeaders : leaders
    let builders = group.get(draw.material)
    if (!builders) {
      builders = new WeakMap()
      group.set(draw.material, builders)
    }
    const data = buffer.buffer
    let leader = builders.get(state)
    if (!leader) {
      leader = new Leader(data.length, updates)
      builders.set(state, leader)
    }
    copies.set(draw, {
      upload: instanced ? (draw.object as InstancedMesh).instanceMatrix.version : undefined,
      leader,
      stamp: -1,
      slot: backend.get(local),
      words: new Uint32Array(data.buffer, data.byteOffset, data.length),
      buffer,
      updates,
      callbacks,
      samplers,
      after,
      arrays: local.bindings.filter(renderArray),
    })
  }
  return copies
}
