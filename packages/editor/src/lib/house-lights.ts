import {
  type AnyNode,
  type AnyNodeId,
  hidesDescendants,
  isNodeKindEnabled,
  type LightingCapability,
  nodeRegistry,
  onRegistryChange,
  useInteractive,
  useScene,
} from '@pascal-app/core'

/**
 * One switch for every light in the project: each node whose kind declares
 * `capabilities.lighting` (catalog lamps, procedural lights, and any plugin kind
 * that opts in). Kinds that don't declare it are never touched.
 *
 * It is a viewing control: each kind switches its lights in `useInteractive`,
 * never in the saved scene, so it makes no undo step, is not autosaved, and
 * works the same in a read-only scene. Reloading shows the lights as authored.
 */
function lightingOf(node: AnyNode): LightingCapability | undefined {
  const lighting = nodeRegistry.get(node.type)?.capabilities?.lighting
  return lighting?.has(node) ? lighting : undefined
}

/**
 * Whether the node is drawn at all: its kind's plugin is installed, and neither it nor anything it
 * sits in (its level, its building) is hidden. A light that isn't drawn lights nothing.
 */
function isShown(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
  installedPlugins: readonly string[] | undefined,
): boolean {
  if (!isNodeKindEnabled(node.type, installedPlugins)) return false
  const seen = new Set<string>()
  for (let at: AnyNode | undefined = node; at && !seen.has(at.id); ) {
    if (at.visible === false && (at === node || hidesDescendants(at))) return false
    seen.add(at.id)
    at = at.parentId ? nodes[at.parentId] : undefined
  }
  return true
}

/** Whether any light shown in the project is lit now. */
export function areHouseLightsOn(): boolean {
  const state = useInteractive.getState()
  // The stored plugin list, as the renderer reads it: a legacy scene that never saved its plugins
  // holds the host's defaults there, and only those plugins' nodes are drawn.
  const { nodes, installedPlugins } = useScene.getState()
  return Object.values(nodes).some(
    (node) =>
      Boolean(lightingOf(node)?.isOn(node, state)) && isShown(node, nodes, installedPlugins),
  )
}

/**
 * Plugin kinds register asynchronously, so a press can come before some kinds in the scene are
 * known. Those nodes are kept here with the press, and follow it once their kind registers.
 */
type LoadedScene = { epoch: string; hydration: object | null }
let pending: { on: boolean; ids: Set<AnyNodeId>; scene: LoadedScene } | null = null

/**
 * Which scene is loaded: every load (`setScene`, `loadScene`, a document load) starts a new
 * document epoch, and `setScene` a new hydration.
 */
function loadedScene(): LoadedScene {
  return { epoch: useScene.document.revision().epoch, hydration: useScene.getState().hydrationId }
}

function isStillLoaded(scene: LoadedScene): boolean {
  const now = loadedScene()
  return now.epoch === scene.epoch && now.hydration === scene.hydration
}
let stopWatching: (() => void) | null = null

function clearPending() {
  stopWatching?.()
  stopWatching = null
  pending = null
}

function applyPending() {
  if (!pending) return
  // The press belongs to the scene it was made in: another one loaded meanwhile drops it.
  if (!isStillLoaded(pending.scene)) {
    clearPending()
    return
  }
  const nodes = useScene.getState().nodes
  for (const id of [...pending.ids]) {
    const node = nodes[id]
    if (node && !nodeRegistry.has(node.type)) continue
    pending.ids.delete(id)
    if (node) lightingOf(node)?.set(node, pending.on)
  }
  if (pending.ids.size === 0) clearPending()
}

/** Switches every light in the project on or off, for viewing. */
export function setHouseLights(on: boolean) {
  clearPending()
  const unknown = new Set<AnyNodeId>()
  for (const node of Object.values(useScene.getState().nodes)) {
    if (nodeRegistry.has(node.type)) lightingOf(node)?.set(node, on)
    else unknown.add(node.id as AnyNodeId)
  }
  if (unknown.size === 0) return
  pending = { on, ids: unknown, scene: loadedScene() }
  const stopRegistry = onRegistryChange(applyPending)
  // The press belongs to this scene: another one loading drops it, so a kind that registers later,
  // or never, does not replay it there.
  const stopScene = useScene.subscribe(() => {
    if (pending && !isStillLoaded(pending.scene)) clearPending()
  })
  stopWatching = () => {
    stopRegistry()
    stopScene()
  }
}

/** Anything lit goes dark; otherwise everything comes on. Returns whether the lights are on. */
export function toggleHouseLights(): boolean {
  const on = !areHouseLightsOn()
  setHouseLights(on)
  return on
}

/**
 * Whether a key press is the walkthrough's all-lights key: L, not typed into a field, not a
 * shortcut (Ctrl/Cmd/Alt+L), and not while the walkthrough is paused or a snapshot is being
 * taken. Shift is allowed: it is the walkthrough's run key.
 */
export function isHouseLightsKey(
  event: Pick<KeyboardEvent, 'code' | 'repeat' | 'ctrlKey' | 'metaKey' | 'altKey'>,
  blocked: { typing: boolean; suspended: boolean; capturing: boolean },
): boolean {
  if (event.code !== 'KeyL' || event.repeat) return false
  if (event.ctrlKey || event.metaKey || event.altKey) return false
  return !blocked.typing && !blocked.suspended && !blocked.capturing
}
