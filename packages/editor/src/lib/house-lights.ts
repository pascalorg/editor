import {
  type AnyNode,
  type LightingCapability,
  nodeRegistry,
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

/** Whether any light in the project is lit as shown now. */
export function areHouseLightsOn(): boolean {
  const state = useInteractive.getState()
  return Object.values(useScene.getState().nodes).some((node) =>
    Boolean(lightingOf(node)?.isOn(node, state)),
  )
}

/** Switches every light in the project on or off, for viewing. */
export function setHouseLights(on: boolean) {
  for (const node of Object.values(useScene.getState().nodes)) lightingOf(node)?.set(node, on)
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
