'use client'

import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  type LightingCapability,
  type Plugin,
  type RendererSource,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import type { ComponentType } from 'react'

/**
 * Streetscape's lights (street, garden, wall, bollard…) each keep their switch on the node, as
 * `lightOn`, and draw from it. Until the plugin declares `capabilities.lighting` itself, this
 * gives its light kinds one where the app registers it:
 *
 * - `set` keeps a viewer's on/off in `useInteractive.lights`; the saved `lightOn` is never written;
 * - the kind's renderer is handed the node with that switch applied, so it draws it lit or dark;
 * - editing the saved `lightOn`, or removing the light, drops the viewer's switch, so the edit
 *   shows whether or not the light is on screen.
 *
 * Only the plugin's own kinds whose defaults carry a boolean `lightOn` are given it.
 */
type SwitchedNode = AnyNode & { lightOn?: boolean }

const streetscapeLighting: LightingCapability = {
  has: (node) => typeof (node as SwitchedNode).lightOn === 'boolean',
  isOn: (node, state) =>
    state.lights[node.id as AnyNodeId] ?? Boolean((node as SwitchedNode).lightOn),
  set: (node, on) => {
    const interactive = useInteractive.getState()
    // Back to where it was saved: nothing left to override.
    if (on === Boolean((node as SwitchedNode).lightOn))
      interactive.removeLight(node.id as AnyNodeId)
    else interactive.setLight(node.id as AnyNodeId, on)
  },
}

/** The node as the viewer shows it: the viewer's switch, if any, over the saved one. */
export function withViewerLightSwitch<N extends SwitchedNode>(node: N, on: boolean | undefined): N {
  return on === undefined || on === node.lightOn ? node : { ...node, lightOn: on }
}

function switchedRenderer(source: RendererSource<AnyNode>): RendererSource<AnyNode> {
  if (source.kind !== 'parametric') return source
  return {
    kind: 'parametric',
    module: async () => {
      const { default: Renderer } = await source.module()
      function SwitchedLightRenderer({ node }: { node: AnyNode }) {
        const on = useInteractive((state) => state.lights[node.id as AnyNodeId])
        return <Renderer node={withViewerLightSwitch(node as SwitchedNode, on)} />
      }
      return { default: SwitchedLightRenderer as ComponentType<{ node: AnyNode }> }
    },
  }
}

function hasOwnLightSwitch(definition: AnyNodeDefinition): boolean {
  try {
    const defaults = (definition.defaults as (() => { lightOn?: unknown }) | undefined)?.()
    return typeof defaults?.lightOn === 'boolean'
  } catch {
    return false
  }
}

/** The kinds given the switch here. */
const switchedKinds = new Set<string>()

/**
 * Drops a light's viewer switch when its saved `lightOn` changes or the light goes away (an
 * edit, undo, or another scene loading), so the saved state shows again.
 */
export function followSavedLights(
  nodes: Record<string, AnyNode>,
  previous: Record<string, AnyNode>,
): void {
  if (nodes === previous) return
  const interactive = useInteractive.getState()
  for (const id of Object.keys(interactive.lights) as AnyNodeId[]) {
    const before = previous[id] as SwitchedNode | undefined
    if (!before || !switchedKinds.has(before.type)) continue
    const now = nodes[id] as SwitchedNode | undefined
    if (now?.type !== before.type || now.lightOn !== before.lightOn) interactive.removeLight(id)
  }
}

let stopFollowing: (() => void) | null = null

function followSavedLightsOnce() {
  stopFollowing ??= useScene.subscribe((state, previous) =>
    followSavedLights(state.nodes, previous.nodes),
  )
}

function withLighting(definition: AnyNodeDefinition): AnyNodeDefinition {
  if (definition.capabilities?.lighting || !hasOwnLightSwitch(definition)) return definition
  switchedKinds.add(definition.kind)
  return {
    ...definition,
    capabilities: { ...definition.capabilities, lighting: streetscapeLighting },
    ...(definition.renderer
      ? { renderer: switchedRenderer(definition.renderer as RendererSource<AnyNode>) }
      : {}),
  } as AnyNodeDefinition
}

/** The streetscape plugin with its light kinds switchable by a viewer. */
export function withStreetscapeLighting(plugin: Plugin): Plugin {
  if (!plugin.nodes) return plugin
  const nodes = plugin.nodes.map(withLighting)
  if (switchedKinds.size > 0) followSavedLightsOnce()
  return { ...plugin, nodes }
}
