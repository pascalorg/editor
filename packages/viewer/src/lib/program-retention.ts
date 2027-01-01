type Loose = { [key: string]: any }

/** How long a program that nothing draws with is kept, and how many of them at most. */
const KEEP_MS = 30_000
const MAX_KEPT = 256

type Kept = { user: Loose; groups: Loose[]; until: number }

/**
 * Keeps the programs of a disposed draw for its replacement.
 *
 * Three drops a node build and its pipeline along with the last draw that uses them. A storey that
 * is baked again and a model that changes its detail level replace a mesh by one with the same
 * program, but dispose the old one first: every program was built again, some 20 ms each on the
 * main thread, for shader code that had not changed.
 *
 * Call it after the renderer initialised. Returns what lets go of everything.
 */
export function retainPrograms(renderer: unknown, now = () => performance.now()): () => void {
  const { _nodes: nodes, _pipelines: pipelines, _bindings: bindings } = (renderer ?? {}) as Loose
  if (!(nodes?.nodeBuilderCache && pipelines?.caches && bindings?._destroyBindings)) return () => {}
  /** By node build, or by pipeline where the build is tied to one object. The oldest come first. */
  const kept = new Map<object, Kept>()
  const deletePipeline = pipelines.delete
  let timer: ReturnType<typeof setTimeout> | undefined

  const letGo = (subject: object) => {
    const { user, groups } = kept.get(subject)!
    kept.delete(subject)
    deletePipeline.call(pipelines, user)
    bindings._destroyBindings(groups)
    nodes.delete(user)
  }
  const sweep = () => {
    timer = undefined
    for (const [subject, { until }] of kept) {
      if (until > now()) break
      letGo(subject)
    }
    schedule()
  }
  const schedule = () => {
    if (kept.size && timer === undefined) timer = setTimeout(sweep, KEEP_MS)
  }

  /** A user in the place of `draw`, counted as Three counts a draw. */
  const keep = (draw: Loose) => {
    const { pipeline } = pipelines.get(draw)
    const state = nodes.get(draw).nodeBuilderState
    if (!(state && pipeline)) return
    const key = nodes.getForRenderCacheKey(draw)
    const shared = nodes.nodeBuilderCache.get(key) === state
    const subject = shared ? state : pipeline
    const known = kept.get(subject)
    if (!known && subject.usedTimes > 1) return
    kept.delete(subject)
    const until = now() + KEEP_MS
    if (known) {
      known.until = until
      kept.set(subject, known)
      return
    }
    const user = { isRenderObject: true, initialCacheKey: key }
    if (shared) {
      nodes.get(user).nodeBuilderState = state
      state.usedTimes++
    }
    pipelines.get(user).pipeline = pipeline
    for (const used of [pipeline, pipeline.vertexProgram, pipeline.fragmentProgram])
      used.usedTimes++
    // The build owns these. Released, they lose the textures that its next draw is made with.
    const groups = ((draw._bindings ?? []) as Loose[]).filter(
      (group) => group.bindings[0]?.groupNode?.shared && bindings.get(group).usedTimes > 0,
    )
    for (const group of groups) bindings.get(group).usedTimes++
    kept.set(subject, { user, groups, until })
    if (kept.size > MAX_KEPT) letGo(kept.keys().next().value!)
    schedule()
  }

  // The first step of the disposal of a draw that touches any of the counts.
  pipelines.delete = function (object: Loose) {
    if (object.isRenderObject) keep(object)
    return deletePipeline.call(this, object)
  }
  return () => {
    clearTimeout(timer)
    timer = undefined
    pipelines.delete = deletePipeline
    for (const subject of [...kept.keys()]) letGo(subject)
  }
}
