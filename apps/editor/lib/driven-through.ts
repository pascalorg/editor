import type { AnyNodeDefinition, Plugin } from '@pascal-app/core'
import type { ViewerContribution } from '@pascal-app/viewer'

/**
 * What a car neither stands on nor stops at, of the plugins this app ships. Until they declare
 * `extensions['pascal:viewer'].drivenThrough` themselves, it is attached where the app registers
 * them, so that the viewer names no kind.
 */
const DRIVEN_THROUGH = new Set([
  'environment:pond',
  'landscape:irrigation-zone',
  'landscape:plant',
  'landscape:pond',
  'landscape:tree',
  'pool:waterfall',
  'trees:flower',
  'trees:grass',
  'trees:tree',
])

function declared(definition: AnyNodeDefinition): AnyNodeDefinition {
  if (!DRIVEN_THROUGH.has(definition.kind)) return definition
  const existing = definition.extensions?.['pascal:viewer'] as ViewerContribution | undefined
  const viewer: ViewerContribution = { ...existing, drivenThrough: true }
  return {
    ...definition,
    extensions: { ...definition.extensions, 'pascal:viewer': viewer },
  } as AnyNodeDefinition
}

export function withDrivenThrough(plugin: Plugin): Plugin {
  return plugin.nodes ? { ...plugin, nodes: plugin.nodes.map(declared) } : plugin
}
