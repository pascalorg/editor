import {
  type AnyNodeId,
  type GeometryScriptSource,
  scriptInteractive,
  useInteractive,
} from '@pascal-app/core'
import {
  type AnimationClip,
  AnimationMixer,
  Group,
  LoopOnce,
  type Matrix4,
  type Object3D,
} from 'three'
import type { ViewerEngine } from '../../engine'

/** A loaded script's transforms are shared only as immutable input. Each opening has its own clock. */
export type ScriptAnimation = {
  model: Object3D
  clips: AnimationClip[]
  local: Matrix4
  targets: Map<string, Object3D>
  source: GeometryScriptSource
}
export const animationsByFrame = new WeakMap<Matrix4, ScriptAnimation>()

export function attachScriptMotion(
  engine: ViewerEngine,
  id: AnyNodeId,
  animation: ScriptAnimation,
) {
  const { model, local, targets, clips, source } = animation
  const interactive = scriptInteractive(source.manifest)
  if (!interactive) return
  const objects = new Map<Object3D, Group>()
  const copy = (source: Object3D) => {
    const target = new Group()
    objects.set(source, target)
    target.name = source.name
    target.position.copy(source.position)
    target.quaternion.copy(source.quaternion)
    target.scale.copy(source.scale)
    for (const child of source.children) target.add(copy(child))
    return target
  }
  const root = new Group()
  local.decompose(root.position, root.quaternion, root.scale)
  root.add(copy(model))
  root.updateMatrixWorld(true)
  const parts = [...targets].map(([key, source]) => {
    const object = objects.get(source)!
    return { key, object, inverse: object.matrixWorld.clone().invert() }
  })
  const mixer = new AnimationMixer(root)
  useInteractive.getState().initItem(id, interactive)
  let running = false
  const actions = interactive.effects.flatMap((effect) => {
    if (effect.kind !== 'animation' || effect.mode !== 'open-close' || effect.control === undefined)
      return []
    const clip = clips.find((clip) => clip.name === effect.clips.on)
    if (!clip) return []
    const action = mixer.clipAction(clip)
    action.setLoop(LoopOnce, 1)
    action.clampWhenFinished = true
    return [{ action, clip, control: effect.control }]
  })
  const sync = () => {
    const values = useInteractive.getState().items[id]?.controlValues
    for (const { action, clip, control } of actions) {
      const next = values?.[control] ? 1 : -1
      if (action.timeScale === next && action.isRunning()) continue
      if ((next < 0 && action.time === 0) || (next > 0 && action.time === clip.duration)) continue
      action.timeScale = next
      action.paused = false
      action.enabled = true
      action.play()
      running = true
    }
    if (running) engine.requestFrame('opening-animation')
  }
  sync()
  const unsubscribe = useInteractive.subscribe((state, before) => {
    if (state.items[id] !== before.items[id]) sync()
  })
  const stop = engine.onFrame('update', (dt) => {
    if (!running) return
    mixer.update(dt)
    root.updateMatrixWorld(true)
    for (const { key, object, inverse } of parts) {
      const delta = object.matrixWorld.clone().multiply(inverse)
      const moving = delta.elements.some(
        (value, index) => Math.abs(value - (index % 5 === 0 ? 1 : 0)) > 1e-7,
      )
      engine.compiler.previewGroup(id, key, moving ? delta : null)
    }
    running = actions.some(({ action }) => action.isRunning())
    if (running) engine.requestFrame('opening-animation')
  })
  return () => {
    stop()
    unsubscribe()
    mixer.stopAllAction()
    mixer.uncacheRoot(root)
    useInteractive.getState().removeItem(id)
    for (const { key } of parts) engine.compiler.previewGroup(id, key, null)
  }
}
