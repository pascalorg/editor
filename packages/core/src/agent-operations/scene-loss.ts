import type { Guard, LossGuard } from '../agent-tools/acknowledge'
import { refuse } from '../agent-tools/refusal'
import { lightsOf, linkedCopies, switchedLight } from '../lib/light-sources'
import { queryNodes } from '../runtime/node-queries'
import { untracked } from '../runtime/reader'
import { registerMeasureFamily } from './scene-measure'
import { levelIdOf } from './scene-queries'
import type { SceneNodes } from './types'

/** Lights and terrain an edit took from the scene; absent when it took none. */
export type SceneLoss = {
  /** Lights the scene gives, a linked storey's counted as its own. */
  lights?: { before: number; after: number }
  /** Luminaires still standing whose switch the edit turned off. */
  switchedOff?: string[]
  terrainTiles?: number
}

/** A cut this small is an ordinary edit, whatever its share of a small scene. */
const FEW_LIGHTS = 5
const LIGHT_CUT = 0.3
const TERRAIN_TILES = 20

const cutsLights = (before: number, after: number) =>
  before - after >= FEW_LIGHTS && before - after > before * LIGHT_CUT

function sceneLights(nodes: SceneNodes): number {
  const copies = linkedCopies(nodes)
  let lights = 0
  // biome-ignore lint/plugin: a plugin's luminaires are of any kind
  for (const node of Object.values(nodes)) {
    const own = lightsOf(node)
    if (own) lights += own * (1 + (copies.get(levelIdOf(nodes, node.id) ?? '') ?? 0))
  }
  return lights
}

/**
 * What an edit took from the scene that its counts by type do not show: a rebuild that leaves most
 * lamps behind, or a patch that switches off a street, otherwise answers "applied" and no more.
 */
export function sceneLoss(before: SceneNodes, after: SceneNodes): SceneLoss | null {
  // Both are only measured: a scene that records its readers' dependencies is not to count this.
  const was = untracked(before)
  const is = untracked(after)
  const switchedOff: string[] = []
  let terrainTiles = 0
  for (const [id, node] of Object.entries(was)) {
    const now = is[id]
    if (now === node) continue
    if (!now) terrainTiles += node.type === 'terrain-tile' ? 1 : 0
    else if (switchedLight(node)?.on && !switchedLight(now)?.on) switchedOff.push(id)
  }
  const lights = { before: sceneLights(was), after: sceneLights(is) }
  if (!(switchedOff.length || terrainTiles || lights.after < lights.before)) return null
  return {
    ...(lights.after < lights.before ? { lights } : {}),
    ...(switchedOff.length ? { switchedOff } : {}),
    ...(terrainTiles ? { terrainTiles } : {}),
  }
}

function readSubtreeLightContributors(nodes: SceneNodes, rootId: string): void {
  const stack = [rootId]
  const seen = new Set<string>(stack)
  while (stack.length) {
    const parentId = stack.pop()!
    for (const child of queryNodes(nodes, { parentId })) {
      lightsOf(child)
      if (!seen.has(child.id)) {
        seen.add(child.id)
        stack.push(child.id)
      }
    }
  }
}

/**
 * Containers whose subtree light count could retroactively cross the refusal threshold if lights
 * are added concurrently: prototypes that lost a linked copy, and container nodes hidden or removed.
 */
function affectedLightContainers(
  before: SceneNodes,
  after: SceneNodes,
): { prototypes: Set<string>; containers: Set<string> } {
  const prototypes = new Set<string>()
  const containers = new Set<string>()
  const copiesBefore = linkedCopies(before)
  const copiesAfter = linkedCopies(after)
  for (const [prototypeId, countBefore] of copiesBefore) {
    if ((copiesAfter.get(prototypeId) ?? 0) < countBefore) {
      prototypes.add(prototypeId)
      containers.add(prototypeId)
    }
  }
  for (const [id, node] of Object.entries(before)) {
    if (node.visible === false || !('children' in node && Array.isArray(node.children))) continue
    const now = after[id]
    if (!now || now.visible === false) containers.add(id)
  }
  return { prototypes, containers }
}

/**
 * Reads, through `nodes`, what an accepted edit's loss was judged on, so an edit that lands
 * meanwhile and could turn it into a refused one invalidates it: how many storeys show each level,
 * the light membership of any prototype or container whose visibility/multiplicity dropped, and
 * once the loss is no small one, every light its share was measured against. An edit that takes no
 * light and removes no storey depends on none.
 */
function readJudgedLights(
  nodes: SceneNodes,
  lost: number,
  affected: { prototypes: ReadonlySet<string>; containers: ReadonlySet<string> },
): void {
  if (lost > 0 || affected.prototypes.size > 0) linkedCopies(nodes)
  for (const containerId of affected.containers) readSubtreeLightContributors(nodes, containerId)
  if (lost < FEW_LIGHTS) return
  for (const id of Object.keys(untracked(nodes)))
    if (lightsOf(untracked(nodes)[id]!)) {
      lightsOf(nodes[id]!)
      levelIdOf(nodes, id)
    }
}

/**
 * Refuses an edit that takes much of the scene's light or terrain, saying what goes, until its
 * caller acknowledges it. Read on the scene as `edit` leaves it, so what goes with a deleted
 * storey counts; the edit is tried on untracked nodes, and only what decides is then read from
 * `nodes`.
 */
export function guardSceneLoss(
  nodes: SceneNodes,
  edit: (nodes: SceneNodes) => SceneNodes,
  acknowledge: readonly Guard[] = [],
): void {
  const before = untracked(nodes)
  const after = edit(before)
  const lost = sceneLoss(before, after)
  const affected = acknowledge.includes('light_sources_cut')
    ? { prototypes: new Set<string>(), containers: new Set<string>() }
    : affectedLightContainers(before, after)
  if (!lost) {
    if (affected.containers.size) readJudgedLights(nodes, 0, affected)
    return
  }
  const { lights, switchedOff, terrainTiles } = lost
  const losses: [LossGuard, string][] = []
  if (lights && cutsLights(lights.before, lights.after))
    losses.push([
      'light_sources_cut',
      `takes the scene from ${lights.before} lights to ${lights.after} (linked storeys counted)`,
    ])
  if (switchedOff)
    losses.push([
      'lights_switched_off',
      `switches off ${switchedOff.length} ${switchedOff.length === 1 ? 'light' : 'lights'} that were on (${switchedOff.slice(0, 5).join(', ')}${switchedOff.length > 5 ? ', …' : ''})`,
    ])
  if (!acknowledge.includes('light_sources_cut') && (lights || affected.containers.size > 0))
    readJudgedLights(nodes, lights ? lights.before - lights.after : 0, affected)
  if (terrainTiles && terrainTiles > TERRAIN_TILES)
    losses.push(['terrain_tiles_deleted', `deletes ${terrainTiles} terrain tiles`])
  const unsaid = losses.filter(([code]) => !acknowledge.includes(code))
  if (!unsaid.length) return
  refuse(
    unsaid[0]![0],
    `This edit ${unsaid.map(([, what]) => what).join(', and ')}. Nothing was changed. If that is meant, repeat it with acknowledge: ${JSON.stringify(losses.map(([code]) => code))}; else keep or replace them in the same edit.`,
    { lost },
  )
}

// Many small edits can lose what no single one does: the measure counts each storey's lights, so a
// look back at a checkpoint says when a storey has lost most of them.
registerMeasureFamily({
  family: 'lights',
  noun: 'light',
  lost: 'gone or switched off',
  tolerance: 0.5,
  order: 90,
  worth: cutsLights,
  places: (nodes) =>
    // biome-ignore lint/plugin: a plugin's luminaires are of any kind
    Object.values(nodes).flatMap((node) => {
      const own = lightsOf(node)
      const levelId = own ? levelIdOf(nodes, node.id) : null
      if (!levelId) return []
      const { position, name } = node as { position?: number[]; name?: string }
      const place = { x: position?.[0] ?? 0, z: position?.[2] ?? 0, ...(name ? { name } : {}) }
      return Array.from({ length: own }, () => ({ levelId, place }))
    }),
})
