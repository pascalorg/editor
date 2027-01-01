import {
  type BatchedMesh,
  type Camera,
  DataTexture,
  RedIntegerFormat,
  UnsignedIntType,
} from 'three'

type BatchBackend = {
  isWebGPUBackend?: boolean
  device?: { queue?: { onSubmittedWorkDone?: () => Promise<void> } }
  get(texture: DataTexture): { texture?: object }
  updateTexture(texture: DataTexture, ...args: unknown[]): unknown
}
type BatchRenderer = { backend?: BatchBackend; _nodes?: { __pascalSharedBatch?: boolean } }
type BatchInternals = { _indirectTexture: DataTexture }

const indirectTextures = new WeakSet<DataTexture>()
const installed = new WeakSet<BatchBackend>()

/**
 * Three 0.187 dirties each batch's indirect texture on every draw. Compare at the upload
 * boundary: suppressing dirty versions earlier can prevent a full binding refresh when
 * a later camera changes the culling/sort order. All renderer bookkeeping stays intact.
 */
function guardBackend(backend: BatchBackend): void {
  if (installed.has(backend)) return
  installed.add(backend)
  const upload = backend.updateTexture
  // Key by GPU resource, not CPU texture: re-creation/context recovery must upload again.
  const uploaded = new WeakMap<object, Uint32Array>()
  backend.updateTexture = function (texture, ...args) {
    if (!indirectTextures.has(texture)) return upload.call(this, texture, ...args)
    const resource = this.get(texture).texture
    const data = texture.image.data
    if (!resource || !(data instanceof Uint32Array)) return upload.call(this, texture, ...args)
    const previous = uploaded.get(resource)
    if (previous?.length === data.length) {
      let changed = false
      for (let i = 0; i < data.length; i++) {
        if (data[i] !== previous[i]) {
          changed = true
          break
        }
      }
      if (!changed) return
    }
    const result = upload.call(this, texture, ...args)
    if (previous?.length === data.length) previous.set(data)
    else uploaded.set(resource, data.slice())
    return result
  }
}

/** Far more than the passes open at once, whose tables must stay. Some passes clone their camera. */
const MAX_TABLES = 32

/**
 * Gives each camera its own draw indices. Three keeps one table per batch and uploads it on the
 * queue at once, but a pass is submitted when it ends: a water mirror drawn inside the main view
 * replaced the table that the main view was about to read, and trees swapped places for a frame.
 */
function cameraTables(batched: BatchedMesh): {
  enter: (camera: Camera, backend?: BatchBackend) => void
  leave: (camera: Camera) => void
} {
  const mesh = batched as unknown as BatchInternals
  /** Least recently drawn first. */
  const tables = new Map<Camera, DataTexture>()
  /** Nested renders (e.g. shadows inside `updateBefore`) restore the outer draw's table on exit. */
  const stack: Array<{ camera: Camera; previous: DataTexture }> = []
  /** Evicted tables wait until the enclosing submit finishes on the GPU before destroying. */
  const retired: Array<{ table: DataTexture; backend?: BatchBackend }> = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let maxVersion = 0

  const disposeTable = (table: DataTexture) => {
    if (table === mesh._indirectTexture) return
    for (const entry of stack) if (entry.previous === table) return
    table.dispose()
  }

  const flushRetired = () => {
    flushTimer = null
    if (retired.length === 0) return
    const pending = retired.splice(0)
    const queues = new Set<() => Promise<void>>()
    for (const item of pending) {
      const done = item.backend?.device?.queue?.onSubmittedWorkDone
      if (typeof done === 'function') queues.add(done.bind(item.backend!.device!.queue))
    }
    const disposeAll = () => {
      for (const item of pending) disposeTable(item.table)
    }
    if (queues.size === 0) {
      disposeAll()
      return
    }
    void Promise.allSettled(Array.from(queues, (fn) => fn())).then(disposeAll)
  }

  const retire = (table: DataTexture, backend?: BatchBackend) => {
    if (table === mesh._indirectTexture) return
    retired.push({ table, backend })
    if (flushTimer !== null) return
    flushTimer = setTimeout(flushRetired, 0)
  }

  const dispose = batched.dispose
  batched.dispose = function () {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    stack.length = 0
    // Three disposes the table in use.
    for (const table of tables.values()) if (table !== mesh._indirectTexture) table.dispose()
    tables.clear()
    for (const item of retired.splice(0))
      if (item.table !== mesh._indirectTexture) item.table.dispose()
    return dispose.call(this)
  }

  return {
    enter: (camera, backend) => {
      const current = mesh._indirectTexture
      stack.push({ camera, previous: current })
      const { data, width, height } = current.image
      let own = tables.get(camera)
      tables.delete(camera)
      if (own && own.image.data!.length !== data!.length) {
        // The batch was resized, and three replaced only the table then in use.
        retire(own, backend)
        own = undefined
      }
      own ??= [...tables.values()].includes(current)
        ? new DataTexture(
            (data as Uint32Array).slice(),
            width,
            height,
            RedIntegerFormat,
            UnsignedIntType,
          )
        : current
      tables.set(camera, own)
      // Three refreshes a bind group when the version differs, whichever texture it is of.
      maxVersion = Math.max(maxVersion, current.version, own.version)
      if (own !== current) own.version = maxVersion
      mesh._indirectTexture = own
      if (tables.size <= MAX_TABLES) return
      // Evict the oldest inactive table; never evict a table still referenced by an outer draw.
      const protectedTables = new Set<DataTexture>([own])
      for (const entry of stack) protectedTables.add(entry.previous)
      for (const [oldest, table] of tables.entries()) {
        if (protectedTables.has(table)) continue
        tables.delete(oldest)
        retire(table, backend)
        if (tables.size <= MAX_TABLES) break
      }
    },
    leave: (camera) => {
      if (stack.length === 0 || stack[stack.length - 1]!.camera !== camera) return
      const { previous } = stack.pop()!
      maxVersion = Math.max(maxVersion, mesh._indirectTexture.version)
      if (stack.length > 0) mesh._indirectTexture = previous
    },
  }
}

export function guardBatchUpload(batched: BatchedMesh): void {
  const beforeRender = batched.onBeforeRender
  const afterRender = batched.onAfterRender
  const tables = cameraTables(batched)
  batched.onBeforeRender = function (...args) {
    const { backend, _nodes: nodes } = args[0] as unknown as BatchRenderer
    if (backend?.isWebGPUBackend) {
      // Only the shared batch program reads the table of the draw; three's own bakes in the first.
      if (nodes?.__pascalSharedBatch && (batched.perObjectFrustumCulled || batched.sortObjects))
        tables.enter(args[2], backend)
      indirectTextures.add((this as unknown as BatchInternals)._indirectTexture)
      guardBackend(backend)
    }
    beforeRender.apply(this, args)
  }
  batched.onAfterRender = function (...args) {
    afterRender.apply(this, args)
    tables.leave(args[2])
  }
}
