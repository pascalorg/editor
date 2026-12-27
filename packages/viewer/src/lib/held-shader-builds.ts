/**
 * Shader builds that outlive the objects drawn with them for a while.
 *
 * Three drops a node build the moment its last render object goes. An edit replaces geometry
 * whole: the old mesh is disposed before the new one is drawn, so when no other mesh shares the
 * material (any small scene) every step of a drag built the same shader again, about 10 ms each
 * on the main thread. A released build is kept here, and the replacement finds it by the same key
 * that lets live objects share one.
 */

/**
 * Released builds kept; the oldest goes first. Counted over door and wall moves, the farthest back
 * a build was asked for again was 24 in a small room and 51 in a furnished house.
 */
export const MAX_HELD_BUILDS = 64

type Build = { usedTimes: number }
type RenderObjectLike = { isRenderObject?: boolean }
type NodeManagerLike = {
  nodeBuilderCache?: Map<unknown, Build>
  get(object: object): { nodeBuilderState?: Build }
  getForRenderCacheKey(renderObject: object): unknown
  delete(object: object): unknown
}

const releases = new WeakMap<object, () => void>()

/** Call after the renderer initialised, and after anything that changes its build keys. */
export function holdShaderBuilds(renderer: unknown): void {
  const nodes = (renderer as { _nodes?: NodeManagerLike } | null)?._nodes
  if (!nodes?.nodeBuilderCache || typeof nodes.delete !== 'function' || releases.has(nodes)) return
  const held = new Map<unknown, Build>()
  /** One taken up again meanwhile is in use, and its next release holds it anew. */
  const drop = (key: unknown, build: Build) => {
    held.delete(key)
    const cache = nodes.nodeBuilderCache!
    if (build.usedTimes === 0 && cache.get(key) === build) cache.delete(key)
  }
  releases.set(nodes, () => {
    for (const [key, build] of [...held]) drop(key, build)
  })
  const release = nodes.delete
  nodes.delete = (object) => {
    const build = (object as RenderObjectLike).isRenderObject
      ? nodes.get(object).nodeBuilderState
      : undefined
    if (!build) return release.call(nodes, object)
    const key = nodes.getForRenderCacheKey(object)
    // Builds specific to one object are never in the cache: nobody could ask for them again.
    const shareable = nodes.nodeBuilderCache!.get(key) === build
    const result = release.call(nodes, object)
    if (!shareable || build.usedTimes > 0) return result
    nodes.nodeBuilderCache!.set(key, build)
    held.delete(key)
    held.set(key, build)
    if (held.size > MAX_HELD_BUILDS) drop(...held.entries().next().value!)
    return result
  }
}

/** With the scene or the renderer gone, nothing asks for them again and they keep its textures. */
export function releaseHeldShaderBuilds(renderer: unknown): void {
  const nodes = (renderer as { _nodes?: object } | null | undefined)?._nodes
  if (nodes) releases.get(nodes)?.()
}
