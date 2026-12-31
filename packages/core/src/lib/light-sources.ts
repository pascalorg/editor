import { type EvaluatedLight, evaluateRecipe } from '../procedural-items/recipe'
import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, ItemNode, LevelNode, ProceduralItemNode } from '../schema'
import { resolveLinkedLevelPrototype } from './level-instance'

type Nodes = Readonly<Record<string, AnyNode>>

/** The lights an item emits: its catalog effects, else those its script declared. */
export function itemLights(item: ItemNode): { lights: number; shadowLights: number } {
  const effects = item.asset?.interactive?.effects?.filter((effect) => effect.kind === 'light')
  const lights = effects?.length ? effects : (item.source?.manifest?.lights ?? [])
  return {
    lights: lights.length,
    shadowLights: lights.filter((light) => light.shadows === true).length,
  }
}

const builtLights = new WeakMap<ProceduralItemNode, readonly EvaluatedLight[]>()

/** The lights a procedural item's recipe builds, evaluated once per version of the node. */
export function recipeLights(item: ProceduralItemNode): readonly EvaluatedLight[] {
  let lights = builtLights.get(item)
  if (!lights) {
    try {
      lights = evaluateRecipe(item.recipe, item.parameters).lights
    } catch {
      // A recipe that does not evaluate is drawn without lamps.
      lights = []
    }
    builtLights.set(item, lights)
  }
  return lights
}

/** A luminaire with its own switch (a street light, a wall pack): a node with a `lightOn`. */
export function switchedLight(node: AnyNode): { on: boolean } | undefined {
  const { lightOn, intensity } = node as { lightOn?: unknown; intensity?: unknown }
  if (typeof lightOn !== 'boolean') return undefined
  return { on: lightOn && intensity !== 0 && node.visible !== false }
}

/** How many lights a node gives now: none when it is hidden or switched off. */
export function lightsOf(node: AnyNode): number {
  if (node.visible === false) return 0
  if (node.type === 'item') return itemLights(node as ItemNode).lights
  if (node.type === 'procedural-item') return recipeLights(node as ProceduralItemNode).length
  return switchedLight(node)?.on ? 1 : 0
}

/** How many linked storeys show each storey's content beside itself, by the storey's id. */
export function linkedCopies(nodes: Nodes): Map<string, number> {
  const copies = new Map<string, number>()
  for (const level of queryNodes<LevelNode>(nodes, { type: 'level' })) {
    if (!level.instanceOf || level.visible === false) continue
    const prototype = resolveLinkedLevelPrototype(nodes, level)?.prototype.id
    if (prototype) copies.set(prototype, (copies.get(prototype) ?? 0) + 1)
  }
  return copies
}
