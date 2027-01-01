import { InstancedMesh, type Material, type Mesh, RenderObjectRefreshType, Vector3 } from 'three'
import { modelViewPosition } from 'three/tsl'
import type { WebGPURenderer } from 'three/webgpu'
import { getEmitterVersion } from '../lib/daylight/emitter-table'
import { renderArray } from './render-bundles-array-cache'
import type { Bucket } from './render-bundles-bucket'
import type { Inputs } from './render-bundles-inputs'
import { type Copy, type Leader, type Leaders, repeatedInputs } from './render-bundles-leaders'
import { syncInPlaceTextureBinding, type TextureUpdater } from './render-bundles-stability'
import type {
  Backend,
  Draw,
  List,
  NodeManager,
  ObjectBuffer,
  ReplayRenderer,
} from './render-bundles-types'

const OPAQUE_TURN = Math.cos((20 * Math.PI) / 180)

export type FastEnv = {
  nodes: NodeManager
  backend: Backend
  internal: ReplayRenderer
  shared: Set<object>
  leaders: Map<Leader, boolean>
}
type FastPlan = {
  sharedReps: { draw: Draw; key: object }[]
  localReps: {
    draw: Draw
    copy: Copy
    words: Uint32Array
    snapshot: Uint32Array
    leaderVersion: number
  }[]
  instanced: { object: InstancedMesh; copy: Copy }[]
  samplers: ObjectBuffer[]
  arrays: { binding: ObjectBuffer; words: Uint32Array; snapshot: Uint32Array }[]
  hasViewCallback: boolean
  snapshotsSynced: boolean
  emitterVersion: number
}

function buildFastPlan(draws: Draw[], copies: WeakMap<Draw, Copy>): FastPlan | undefined {
  if (!draws.length) return
  const sharedReps: FastPlan['sharedReps'] = []
  const localReps: FastPlan['localReps'] = []
  const instanced: FastPlan['instanced'] = []
  const samplers: ObjectBuffer[] = []
  const arrays: FastPlan['arrays'] = []
  const seen = new Set<object>()
  const seenLocal = new Map<Material, Set<object>>()
  let hasViewCallback = false

  for (const draw of draws) {
    const copy = copies.get(draw)
    if (!copy) return
    const raw = copy.buffer.buffer
    if (!(raw instanceof Float32Array)) return
    if (draw.object instanceof InstancedMesh) instanced.push({ object: draw.object, copy })
    for (const group of draw.getBindings()) {
      for (const b of group.bindings) {
        if (
          (b.isNodeUniformsGroup || b.isNodeUniformBuffer) &&
          b.groupNode?.shared &&
          !seen.has(b)
        ) {
          seen.add(b)
          sharedReps.push({ draw, key: b })
        }
      }
    }
    for (const s of copy.samplers) {
      if (!seen.has(s)) {
        seen.add(s)
        samplers.push(s)
      }
    }
    for (const arr of copy.arrays) {
      const data = arr.buffer
      if (!seen.has(data)) {
        seen.add(data)
        const words = new Uint32Array(data.buffer, data.byteOffset, data.length)
        arrays.push({ binding: arr, words, snapshot: new Uint32Array(data.length) })
      }
    }
    for (const node of copy.callbacks) if (node === modelViewPosition) hasViewCallback = true
    const state = draw.getNodeBuilderState()
    let states = seenLocal.get(draw.material)
    if (!states) {
      states = new Set()
      seenLocal.set(draw.material, states)
    }
    if (!states.has(state)) {
      states.add(state)
      const words = new Uint32Array(raw.buffer, raw.byteOffset, raw.length)
      localReps.push({
        draw,
        copy,
        words,
        snapshot: new Uint32Array(raw.length),
        leaderVersion: -1,
      })
    }
  }
  return {
    sharedReps,
    localReps,
    instanced,
    samplers,
    arrays,
    hasViewCallback,
    snapshotsSynced: false,
    emitterVersion: -1,
  }
}

// Uniform writes preserve GPUBindGroup identity. Texture/storage replacements
// (e.g. resizing the daylight LUT) can change it *inside* r187's replay update.
// Re-encode just the affected commands before addBundle queues the old handles.
export class Recording {
  visible = 0
  pending?: List
  replayedOnce = false
  constructor(readonly bucket: Bucket) {}

  glass?: { orders: WeakMap<Mesh, Inputs>; stamp: number; count: number; resort: boolean }
  private gpu?: object
  private readonly recordedDirection = new Vector3()
  private copies?: WeakMap<Draw, Copy>
  private fastPlan?: FastPlan
  private forceFullStamp = -1
  private instancedSync = 0
  private readonly bindings: { data: { group?: object }; group?: object }[] = []

  syncFastPlan() {
    const plan = this.fastPlan
    if (!plan) return
    if (this.instancedSync > 0) {
      this.instancedSync--
      for (const { copy } of plan.instanced) copy.upload = -1
      return
    }
    for (const r of plan.localReps) {
      r.snapshot.set(r.words)
      r.leaderVersion = r.copy.leader.fastVersion
    }
    for (const a of plan.arrays) a.snapshot.set(a.words)
    for (const { object, copy } of plan.instanced) copy.upload = object.instanceMatrix.version
    plan.emitterVersion = getEmitterVersion()
    plan.snapshotsSynced = true
    this.replayedOnce = true
  }

  tryFastReplay(env: FastEnv, stamp: number, moving: boolean): boolean {
    const plan = this.fastPlan
    if (
      this.glass ||
      !this.replayedOnce ||
      !this.bucket.complete ||
      !plan?.snapshotsSynced ||
      (moving && plan.hasViewCallback) ||
      plan.emitterVersion !== getEmitterVersion() ||
      this.bindings.some((slot) => slot.data.group !== slot.group)
    )
      return false
    if (plan.instanced.some(({ object, copy }) => copy.upload !== object.instanceMatrix.version)) {
      plan.snapshotsSynced = false
      this.instancedSync = 1
      return false
    }
    const { nodes, backend, internal, shared } = env
    const bindings = internal._bindings!
    const updateBefore = nodes.updateBefore!
    const updateForRender = nodes.updateForRender!
    const bail = () => {
      this.forceFullStamp = stamp
      return false
    }
    for (const { draw, key } of plan.sharedReps) {
      if (shared.has(key)) continue
      shared.add(key)
      updateBefore.call(nodes, draw)
      updateForRender.call(nodes, draw)
      bindings.updateSharedForRender(draw)
      nodes.updateAfter(draw)
    }
    for (const rep of plan.localReps) {
      const leader = rep.copy.leader
      const cached = env.leaders.get(leader)
      if (cached === true && rep.leaderVersion === leader.fastVersion) continue
      if (cached === false) return bail()
      const fresh = rep.leaderVersion === leader.fastVersion
      updateBefore.call(nodes, rep.draw)
      updateForRender.call(nodes, rep.draw)
      nodes.updateAfter(rep.draw)
      for (const b of rep.copy.samplers) {
        if (!syncInPlaceTextureBinding(b, internal._textures, true)) {
          if (fresh) {
            leader.fastVersion++
            env.leaders.set(leader, false)
          }
          return bail()
        }
      }
      for (const u of rep.copy.buffer.uniforms) rep.copy.buffer.updateByType(u)
      const { words, snapshot } = rep
      for (let i = 0; i < words.length; i++) {
        if (words[i] !== snapshot[i]) {
          backend.updateBinding(rep.copy.buffer)
          rep.copy.buffer.clearUpdateRanges()
          if (fresh) {
            leader.fastVersion++
            env.leaders.set(leader, false)
          }
          return bail()
        }
      }
      rep.copy.buffer.clearUpdateRanges()
      if (fresh) env.leaders.set(leader, true)
    }
    for (const b of plan.samplers) {
      if (!syncInPlaceTextureBinding(b, internal._textures)) return bail()
    }
    for (const { binding, words, snapshot } of plan.arrays) {
      if (!renderArray(binding)) return bail()
      for (let i = 0; i < words.length; i++) if (words[i] !== snapshot[i]) return bail()
    }
    return true
  }

  refresh(
    draw: Draw,
    nodes: NodeManager,
    backend: Backend,
    stamp: number,
    textures?: TextureUpdater,
  ) {
    if (this.forceFullStamp === stamp) return RenderObjectRefreshType.FULL
    // Daylight and room uniforms also live in the per-object buffer.
    const copy = this.copies?.get(draw)
    if (!copy?.leader.canSkip(copy, stamp)) return RenderObjectRefreshType.FULL
    // A shadow pass can upload a different prefix into the same GPU buffer.
    // Keep the commands, but refresh that attribute before the eye replay.
    if (
      draw.object instanceof InstancedMesh &&
      copy.upload !== draw.object.instanceMatrix.version
    ) {
      copy.upload = draw.object.instanceMatrix.version
      return RenderObjectRefreshType.FULL
    }
    const frame = nodes.getNodeFrameForRender(draw)
    // A sampler swap need not change UBO bytes.
    for (const node of copy.callbacks) frame.updateNode(node)
    for (const binding of copy.samplers) {
      if (!syncInPlaceTextureBinding(binding, textures, true)) return RenderObjectRefreshType.FULL
    }
    // Shared light arrays still have separate GPU destinations.
    for (const array of copy.arrays) {
      if (!renderArray(array)) return RenderObjectRefreshType.FULL
      backend.updateBinding(array)
    }
    let dirty = false
    for (const uniform of copy.updates) {
      if (copy.buffer.updateByType(uniform)) dirty = true
    }
    if (dirty) {
      backend.updateBinding(copy.buffer)
      copy.buffer.clearUpdateRanges()
    }
    // NONE bypasses NodeManager.updateAfter, including Instance.js's
    // afterObject copy of instance matrices for the velocity attachment.
    if (copy.after) nodes.updateAfter(draw)
    return RenderObjectRefreshType.NONE
  }

  reuse(
    backend: Backend,
    context: object,
    bundle: object,
    renderer: WebGPURenderer,
    leaders: Leaders,
    instanceLeaders: Leaders,
    moving: boolean,
    direction: Vector3,
  ) {
    const data = backend.get(bundle)
    if (!data.bundleGPU || !data.renderObjects) return 'unavailableDraws'
    const prior = data.bundleGPU === this.gpu
    if (!prior) this.recordedDirection.copy(direction)
    else {
      // Depth-tested opaque draws can retain their order through a small cumulative turn.
      const defer = moving && this.recordedDirection.dot(direction) > OPAQUE_TURN
      const reorder =
        this.glass?.resort ?? (renderer.sortObjects && !defer && this.bucket.orderChanged())
      const sameBindings = this.bindings.every((slot) => slot.data.group === slot.group)
      if (!reorder && sameBindings) return 'replay'
      // Updating a binding or command order does not require reprojection.
      // Keep r187's renderObjects in their original refresh order.
      if (reorder && !this.glass) {
        this.bucket.sortCommands()
        this.recordedDirection.copy(direction)
      }
      const members = this.glass?.orders ?? this.bucket.members
      const draws = data.renderObjects
        .slice()
        .sort((a, b) => members.get(a.object)!.order - members.get(b.object)!.order)
      backend.beginBundle(context)
      try {
        for (const draw of draws) backend.draw(draw, renderer.info)
      } finally {
        backend.finishBundle(context, bundle)
      }
      if (sameBindings) {
        this.gpu = data.bundleGPU
        return 'reorderDraws'
      }
    }
    this.gpu = data.bundleGPU
    this.replayedOnce = false
    this.instancedSync = 0
    this.copies = repeatedInputs(backend, data.renderObjects, leaders, instanceLeaders)
    this.fastPlan = this.glass ? undefined : buildFastPlan(data.renderObjects, this.copies)
    this.bindings.length = 0
    const seen = new Set<object>()
    for (const object of data.renderObjects) {
      for (const binding of object.getBindings()) {
        if (seen.has(binding)) continue
        seen.add(binding)
        const slot = backend.get(binding)
        this.bindings.push({ data: slot, group: slot.group })
      }
    }
    return prior ? 'rebindDraws' : 'recordDraws'
  }
}
