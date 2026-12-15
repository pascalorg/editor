'use client'

import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  type LightingCapability,
  type Plugin,
  type RendererSource,
  useInteractive,
} from '@pascal-app/core'
import { type ComponentType, useEffect, useRef } from 'react'

/**
 * Streetscape's lights (street, garden, wall, bollard…) each keep their switch on the node, as
 * `lightOn`, and draw from it. Until the plugin declares `capabilities.lighting` itself, this
 * gives its light kinds one where the app registers it:
 *
 * - `set` keeps a viewer's on/off in `useInteractive.lights`; the saved `lightOn` is never written;
 * - the kind's renderer is handed the node with that switch applied, so it draws it lit or dark;
 * - editing the saved `lightOn` drops the viewer's switch, so the edit shows.
 *
 * Only the plugin's own kinds whose defaults carry a boolean `lightOn` are given it.
 */
type SwitchedNode = AnyNode & { lightOn?: boolean }

const streetscapeLighting: LightingCapability = {
  has: (node) => typeof (node as SwitchedNode).lightOn === 'boolean',
  isOn: (node, state) => state.lights[node.id as AnyNodeId] ?? Boolean((node as SwitchedNode).lightOn),
  set: (node, on) => {
    const interactive = useInteractive.getState()
    // Back to where it was saved: nothing left to override.
    if (on === Boolean((node as SwitchedNode).lightOn)) interactive.removeLight(node.id as AnyNodeId)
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
        const id = node.id as AnyNodeId
        const on = useInteractive((state) => state.lights[id])
        const saved = (node as SwitchedNode).lightOn
        const shown = useRef(saved)
        useEffect(() => {
          if (shown.current === saved) return
          shown.current = saved
          useInteractive.getState().removeLight(id)
        }, [id, saved])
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

function withLighting(definition: AnyNodeDefinition): AnyNodeDefinition {
  if (definition.capabilities?.lighting || !hasOwnLightSwitch(definition)) return definition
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
  return plugin.nodes ? { ...plugin, nodes: plugin.nodes.map(withLighting) } : plugin
}
