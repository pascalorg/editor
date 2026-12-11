import { type AnyNode, type AnyNodeId, useInteractive, useScene } from '@pascal-app/core'

/**
 * One switch for every light in the project: the catalog lamps' shared default (each lamp's own
 * toggle follows it), and the lights that store a `lightOn` of their own, as streetscape's garden,
 * porch and street lights do.
 *
 * It is a viewing control, like the lamp default it drives, so it stays out of undo history: an
 * undo cannot take back half of it. A read-only scene (loading, a version preview) is left as is.
 */
function hasOwnSwitch(node: AnyNode): node is AnyNode & { lightOn: boolean } {
  return typeof (node as { lightOn?: unknown }).lightOn === 'boolean'
}

/** Whether anything is lit: the lamp default, or any light with a switch of its own. */
export function areHouseLightsOn(): boolean {
  if (useInteractive.getState().lampDefault) return true
  return Object.values(useScene.getState().nodes).some((node) => hasOwnSwitch(node) && node.lightOn)
}

/** Switches every light; false when the scene is read-only and nothing was changed. */
export function setHouseLights(on: boolean): boolean {
  const scene = useScene.getState()
  if (scene.readOnly) return false
  useInteractive.getState().setLampDefault(on, true)
  const updates = Object.values(scene.nodes)
    .filter((node) => hasOwnSwitch(node) && node.lightOn !== on)
    .map((node) => ({ id: node.id as AnyNodeId, data: { lightOn: on } as Partial<AnyNode> }))
  if (updates.length > 0) {
    // Published, so autosave writes it, though undo history does not record it.
    useScene.transaction(() => useScene.getState().updateNodes(updates), {
      origin: 'local',
      history: 'ignore',
      publish: true,
    })
  }
  return true
}

/** Anything lit goes dark; otherwise everything comes on. Returns whether the lights are on. */
export function toggleHouseLights(): boolean {
  const on = !areHouseLightsOn()
  return setHouseLights(on) ? on : !on
}
