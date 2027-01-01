import type { Light, LightShadow, Object3D, Scene } from 'three'
import { traverseCompiled } from '../../engine/compiler/stand-in'
import { getLayoutRevision, isLayoutObserved } from '../layer-pass'
import { cascadesOf } from '../shadow-cascades'

type ShadowLight = Light & { shadow?: LightShadow }

const sceneLights = new WeakMap<Scene, { revision: number; lights: ShadowLight[] }>()

// Consecutive slices see the same lights. An observed scene reports every insertion and
// removal; castShadow and a replaced shadow are not reported, so read both on each slice.
function lightsIn(scene: Scene) {
  const known = sceneLights.get(scene)
  const observed = isLayoutObserved(scene)
  if (observed && known?.revision === getLayoutRevision()) return known.lights
  const lights: ShadowLight[] = []
  // Compiled parts are never lights. Walking past them avoids building their proxies.
  traverseCompiled(
    scene,
    (object) => {
      if ((object as Light).isLight) lights.push(object as ShadowLight)
    },
    () => {},
  )
  if (observed) sceneLights.set(scene, { revision: getLayoutRevision(), lights })
  return lights
}

// r187 assigns needsUpdate inside bake(), even on hidden lights. Keep pending
// beauty updates intact and catch temporary DirectionalLights added for SunLights.
export function withFrozenShadows(scene: Scene, bake: () => void) {
  const saved = new Map<LightShadow, { auto: boolean; descriptor: PropertyDescriptor }>()
  const freeze = (light: ShadowLight) => {
    const shadow = light.shadow
    if (!light.castShadow || !shadow || saved.has(shadow)) return
    const descriptor = Object.getOwnPropertyDescriptor(shadow, 'needsUpdate')!
    Object.defineProperty(shadow, 'needsUpdate', {
      configurable: true,
      enumerable: descriptor.enumerable,
      get: () => false,
      set: () => {},
    })
    saved.set(shadow, { auto: shadow.autoUpdate, descriptor })
    shadow.autoUpdate = false
    // Cascade lights have no `isLight`.
    for (const cascade of cascadesOf(shadow)?.lights ?? []) freeze(cascade as ShadowLight)
  }
  const added = ({ child }: { child: Object3D }) => {
    if ((child as Light).isLight) freeze(child as ShadowLight)
  }
  scene.addEventListener('childadded', added)
  try {
    for (const light of lightsIn(scene)) freeze(light)
    bake()
  } finally {
    scene.removeEventListener('childadded', added)
    for (const [shadow, { auto, descriptor }] of saved) {
      Object.defineProperty(shadow, 'needsUpdate', descriptor)
      shadow.autoUpdate = auto
    }
  }
}
