type Loose = { [key: string]: any }
/** What one camera drew in one frame: a point light has six faces for its one camera. */
type Pass = { frame: number; at: number }

/** How long a pass can do without a mesh before what drew it is freed. */
const KEEP_MS = 10_000
/** A slice of the work takes some 4 ms, and does not wait for ever for a page to be idle. */
const SLICE_MS = 4
const SLICE_DRAWS = 200
const SLICE_WAIT_MS = 50

const DRAWN = Symbol('pascal:drawn')
type Draw = Loose & { [DRAWN]?: Pass }

const FREED = Symbol('pascal:freed')
type Listener = { [FREED]?: true }

/**
 * Frees what three keeps to draw a mesh that its passes no longer draw.
 *
 * Three keeps a render object, with its uniform buffers, per mesh and pass until the material is
 * disposed. Disposing the geometry does not free its arrays, which the render object holds. None of
 * it ends by itself here: a bake draws one merged mesh in place of thousands, the storeys around a
 * walk come and go, and all of them share their materials. A tower kept 160,000 of them for 2,000
 * draws, with 800 MB of merged geometry that was already thrown away.
 *
 * Freed are the casters that the latest shadow map of their light does without, and the draws of
 * meshes that are in no scene any more. A mesh of the scene keeps its own while it is hidden: it
 * can come back at any frame, and kept draws are submitted again without asking for them here.
 * Three makes a new one for a mesh that returns.
 *
 * Call it after the renderer initialised. Returns what stops it.
 */
export function freeUnusedRenderObjects(
  renderer: unknown,
  now = () => performance.now(),
): () => void {
  const {
    _objects: objects,
    _nodes: nodes,
    _pipelines: pipelines,
    info,
  } = (renderer ?? {}) as Loose
  const all: Set<Draw> | undefined = objects?._renderObjects
  if (!(all && nodes && pipelines && info)) return () => {}
  const passes = new WeakMap<object, Pass>()
  const { get } = objects
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancelSlice: (() => void) | undefined
  let rest: Iterator<Draw> | undefined
  /** Whether something is still to be looked at again after this round. */
  let again = false

  const wait = () => {
    if (timer === undefined && !rest) timer = setTimeout(start, KEEP_MS)
  }
  const start = () => {
    timer = undefined
    again = false
    rest = all.values()
    slice()
  }
  const slice = () => {
    cancelSlice = whenIdle(() => {
      const end = now() + SLICE_MS
      const unused: Draw[] = []
      do {
        const { value, done } = rest!.next()
        if (done) {
          rest = cancelSlice = undefined
          break
        }
        if (isUnused(value)) unused.push(value)
      } while (unused.length < SLICE_DRAWS && now() < end)
      if (unused.length) disposeAll(unused)
      if (rest) slice()
      else if (again) wait()
    })
  }
  const isUnused = (draw: Draw) => {
    const drawn = draw[DRAWN]
    if (!drawn || drawn === passes.get(draw.camera)) return false
    if (!draw.material.isShadowPassMaterial && (draw.bundle || isInScene(draw.object))) return false
    if (now() - drawn.at < KEEP_MS) {
      again = true
      return false
    }
    return true
  }
  const disposeAll = (draws: Draw[]) => {
    const restore = setListenersAside(draws)
    try {
      for (const draw of draws) {
        // The last user of a program would take it along, and the next mesh would build it again.
        const { pipeline } = pipelines.get(draw)
        const { nodeBuilderState } = nodes.get(draw)
        if (!(pipeline?.usedTimes > 1 && nodeBuilderState?.usedTimes > 1)) continue
        draw.onMaterialDispose[FREED] = draw.onLightsNodeDispose[FREED] = true
        draw.dispose()
      }
    } finally {
      restore()
    }
  }

  objects.get = function (...args: Loose[]) {
    const draw: Draw = get.apply(this, args)
    const camera = args[3]!
    let pass = passes.get(camera)
    if (pass?.frame !== info.frame) {
      pass = { frame: info.frame, at: now() }
      passes.set(camera, pass)
      again = true
      wait()
    }
    draw[DRAWN] = pass
    return draw
  }

  return () => {
    clearTimeout(timer)
    cancelSlice?.()
    timer = rest = cancelSlice = undefined
    objects.get = get
  }
}

/**
 * Every draw of a cascade listens to one material, and every draw to one lights node. Three looks through all
 * 120,000 listeners to remove one, for ten times the rest of the disposal. It finds none here, and
 * those of the freed draws are dropped at once in the end.
 */
function setListenersAside(draws: readonly Draw[]): () => void {
  const lists = new Map<Loose, Listener[]>()
  for (const { material, lightsNode, _sourceMaterial } of draws) {
    for (const emitter of [material, lightsNode, _sourceMaterial]) {
      const listeners = emitter?._listeners
      if (!listeners?.dispose || lists.has(listeners)) continue
      lists.set(listeners, listeners.dispose)
      listeners.dispose = []
    }
  }
  return () => {
    for (const [listeners, list] of lists) {
      listeners.dispose = list.filter((listener) => !listener[FREED]).concat(listeners.dispose)
    }
  }
}

function isInScene(object: Loose): boolean {
  let root = object
  while (root.parent) root = root.parent
  return root.isScene === true
}

/** Runs `work` between two frames. */
function whenIdle(work: () => void): () => void {
  // Safari has no idle callback.
  if (typeof requestIdleCallback === 'undefined') {
    const id = setTimeout(work, SLICE_WAIT_MS)
    return () => clearTimeout(id)
  }
  const id = requestIdleCallback(work, { timeout: SLICE_WAIT_MS })
  return () => cancelIdleCallback(id)
}
