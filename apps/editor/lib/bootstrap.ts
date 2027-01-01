import { mintHostPanel, mintPlugin } from '@mint/pascal-plugin'
import {
  type AnyNodeDefinition,
  discoverPlugins,
  extendPluginDiscovery,
  loadPlugin,
  nodeRegistry,
  registerBuiltinEditRules,
  registerNode,
} from '@pascal-app/core'
import { sdfChecksFromEnv, setSdfChecks } from '@pascal-app/core/usage-field'
import { registerEditorHostPanel } from '@pascal-app/editor'
import { builtinPlugin } from '@pascal-app/nodes'
import { bonesHostPanel, bonesPlugin } from '@pascal-app/plugin-bones'
import {
  environmentHostPanel,
  environmentPlugin,
  environmentPresentation,
} from '@pascal-app/plugin-environment'
import { treesHostPanel, treesPlugin } from '@pascal-app/plugin-trees'
import { configureViewer, registerViewerPresentation } from '@pascal-app/viewer'
import { webXRHostPanel, webXRPlugin } from '@webxr/plugin'
import { withDrivenThrough } from './driven-through'

configureViewer({
  sfxBaseUrl: '/audios/sfx',
  iconsBaseUrl: '/icons',
  assetsBaseUrl: process.env.NEXT_PUBLIC_ASSETS_CDN_URL,
  storageUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
})

// Usage checks (passages, turning circles, flow widths) are off unless the build says so; Next
// inlines the NEXT_PUBLIC_ mirror of the server's PASCAL_SDF_CHECKS.
setSdfChecks(sdfChecksFromEnv(process.env.NEXT_PUBLIC_PASCAL_SDF_CHECKS))

// Idempotency guards: HMR can reload this module, but `registerNode`
// throws on duplicate kinds. Flags live in the module closure so they
// reset on a hard reload but survive within a session.
let builtinsLoaded = false
let externalsKickedOff = false

function isDev(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env
  return env?.NODE_ENV !== 'production'
}

/**
 * Synchronously register every built-in node kind. Runs as a side
 * effect at module import time so the registry is populated *before*
 * any downstream React tree renders — the previous async kick-off
 * (`void loadBuiltinNodes()`) only registered in a microtask, letting
 * the first SSR / hydration pass see an empty registry. The mismatch
 * surfaced as a hydration error at the `<html>` element and every
 * `NodeRenderer` resolving to `null` until later renders.
 *
 * `discoverPlugins()` (which may hit the network for external packs)
 * stays async and runs separately via `loadExternalPlugins()`.
 */
function loadBuiltinsSync(): void {
  if (builtinsLoaded) return
  builtinsLoaded = true
  for (const def of builtinPlugin.nodes ?? []) {
    // Skip kinds the registry already has. The module-closure flag
    // above resets on HMR, but the registry singleton (in @pascal-app/core)
    // persists — without this guard we'd throw on the first duplicate.
    if (nodeRegistry.has((def as AnyNodeDefinition).kind)) continue
    registerNode(def as AnyNodeDefinition)
  }
  registerBuiltinEditRules()

  if (isDev()) {
    const kinds = Array.from(nodeRegistry.entries(), ([k]) => k)
    if (typeof console !== 'undefined') {
      console.info(
        `[pascal:registry] loaded ${builtinPlugin.id} v${builtinPlugin.apiVersion} (${kinds.length} kinds: ${kinds.join(', ') || '∅'})`,
      )
    }
    // Expose the registry on globalThis for ad-hoc dev inspection. In
    // prod the registry is reachable through @pascal-app/core's
    // exports only.
    if (typeof globalThis !== 'undefined') {
      ;(globalThis as { __pascalNodeRegistry?: typeof nodeRegistry }).__pascalNodeRegistry =
        nodeRegistry
    }
  }
}

/**
 * Phase 6 plugin discovery hook — runs once, asynchronously, after the
 * synchronous builtins are already registered. Apps that ship external
 * node packs override the discovery via `setPluginDiscovery(...)`
 * before this module loads. See `wiki/architecture/plugin-authoring.md`.
 */
export async function loadExternalPlugins(): Promise<void> {
  if (externalsKickedOff) return
  externalsKickedOff = true
  const externals = await discoverPlugins()
  for (const plugin of externals) {
    await loadPlugin(plugin)
  }
  if (isDev() && externals.length > 0 && typeof console !== 'undefined') {
    console.info(`[pascal:registry] + ${externals.length} discovered plugin(s)`)
  }
}

// Register the first-party example node plugin alongside any host-provided
// discovery source instead of replacing it. Its Nature rail panel is host UI,
// so it is registered separately from the core plugin manifest.
extendPluginDiscovery(async () => [withDrivenThrough(treesPlugin)])
registerEditorHostPanel(treesHostPanel)
extendPluginDiscovery(async () => [withDrivenThrough(environmentPlugin)])
registerEditorHostPanel(environmentHostPanel)
registerViewerPresentation(environmentPresentation)
extendPluginDiscovery(async () => [bonesPlugin])
// Opt-in: Bones ships uninstalled — users enable it per scene from the
// Plugins panel (engineering X-ray is a specialist view, not a default).
registerEditorHostPanel({ ...bonesHostPanel, defaultInstalled: false })
extendPluginDiscovery(async () => [mintPlugin])
registerEditorHostPanel(mintHostPanel)
extendPluginDiscovery(async () => {
  const { poolHostPanel, poolPlugin } = await import('@pascal-app/plugin-pool')
  registerEditorHostPanel(poolHostPanel)
  const { withPoolWaterBodies } = await import('./pool-water')
  const { withPoolWalk } = await import('./pool-walk')
  return [withDrivenThrough(withPoolWalk(withPoolWaterBodies(poolPlugin)))]
})
extendPluginDiscovery(async () => {
  const { landscapeHostPanel, landscapePlugin } = await import('@pascal-app/plugin-landscape')
  registerEditorHostPanel(landscapeHostPanel)
  return [withDrivenThrough(landscapePlugin)]
})
extendPluginDiscovery(async () => {
  const { bathSpaceHostPanel, bathSpacePlugin } = await import('@pascal-app/plugin-bath-space')
  registerEditorHostPanel(bathSpaceHostPanel)
  return [bathSpacePlugin]
})
extendPluginDiscovery(async () => {
  const { streetscapeHostPanel, streetscapePlugin } = await import('@pascal-app/plugin-streetscape')
  registerEditorHostPanel({
    ...streetscapeHostPanel,
    creator: { name: 'Sudhir Yadav', url: 'https://github.com/sudhir9297' },
  })
  const { withStreetscapeLighting } = await import('./streetscape-lighting')
  return [withStreetscapeLighting(streetscapePlugin)]
})
extendPluginDiscovery(async () => [webXRPlugin])
registerEditorHostPanel(webXRHostPanel)

loadBuiltinsSync()
void loadExternalPlugins()
