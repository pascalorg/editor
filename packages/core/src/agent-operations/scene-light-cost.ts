import { itemLights, linkedCopies, recipeLights } from '../lib/light-sources'
import type { NodePerfCost } from '../registry/types'
import type { AnyNode, ItemNode, ProceduralItemNode } from '../schema'
import type { PerfCostResolver } from './geometry-perf-checks'
import { levelIdOf, queryNodes } from './scene-queries'
import type { SceneNodes } from './types'

/** Whether a node is drawn: neither it nor what holds it is hidden (a hidden site hides itself only). */
export function visible(nodes: SceneNodes, node: AnyNode): boolean {
  const seen = new Set<string>()
  for (
    let at: AnyNode | undefined = node;
    at && !seen.has(at.id);
    at = at.parentId ? nodes[at.parentId] : undefined
  ) {
    if (at.visible === false && at.type !== 'site') return false
    seen.add(at.id)
  }
  return true
}

/** Whether a node hangs under a linked storey, which draws its prototype's content, not its own. */
export function underLinkedLevel(nodes: SceneNodes, node: AnyNode): boolean {
  const seen = new Set<string>()
  for (
    let at: AnyNode | undefined = node;
    at && !seen.has(at.id);
    at = at.parentId ? nodes[at.parentId] : undefined
  ) {
    if (at.type === 'level' && at.instanceOf) return true
    seen.add(at.id)
  }
  return false
}

/** How many times each node is drawn: once, and once more on every visible storey linked to its own. */
export function storeyPlacements(nodes: SceneNodes): (node: AnyNode) => number {
  const linked = linkedCopies(nodes)
  if (!linked.size) return () => 1
  return (node) => 1 + (linked.get(levelIdOf(nodes, node.id) ?? '') ?? 0)
}

type LightCount = { total: number; shadowed: number }

export type SceneLightCost = {
  /** Lights as the scene holds them, each once. */
  authored: LightCount
  /** Lights projected: a prototype storey's repeat on every visible storey linked to it, as a
   * detach makes them. The view draws none of the repeats yet. */
  expanded: LightCount
  /** The nodes with a light that casts shadows, by id. */
  shadowNodeIds: string[]
}

type NodeLights = Pick<NodePerfCost, 'lights' | 'shadowLights'>

function nodeLights(node: AnyNode): NodeLights | undefined {
  if (node.type === 'item') return itemLights(node as ItemNode)
  if (node.type === 'procedural-item')
    return { lights: recipeLights(node as ProceduralItemNode).length, shadowLights: 0 }
  return undefined
}

/**
 * The lights of the visible scene, projected on linked storeys as `lighting_facts` counts them:
 * what a kind's `perfCost` declares, else an item's own lamps and a procedural item's recipe lamps.
 */
export function sceneLightCost(
  nodes: SceneNodes,
  costOf: Pick<PerfCostResolver, 'kinds' | 'cost'>,
): SceneLightCost {
  const placements = storeyPlacements(nodes)
  const authored = { total: 0, shadowed: 0 }
  const expanded = { total: 0, shadowed: 0 }
  const shadowNodeIds: string[] = []
  const kinds = [...new Set([...costOf.kinds, 'item', 'procedural-item'])] as AnyNode['type'][]
  for (const node of queryNodes(nodes, { type: kinds })) {
    if (!visible(nodes, node) || underLinkedLevel(nodes, node)) continue
    const own = costOf.cost(node, nodes) ?? nodeLights(node)
    if (!own?.lights) continue
    const times = placements(node)
    authored.total += own.lights
    authored.shadowed += own.shadowLights
    expanded.total += own.lights * times
    expanded.shadowed += own.shadowLights * times
    if (own.shadowLights) shadowNodeIds.push(node.id)
  }
  return { authored, expanded, shadowNodeIds: shadowNodeIds.sort((a, b) => a.localeCompare(b)) }
}
